import {
  API_BASE_URL,
  API_KEY,
  API_REQUEST_TIMEOUT,
  BOARD_CACHE_TTL,
  BOARD_CONFIG,
  STOPS,
  TRAVEL_TIMES,
  PragueStation,
} from '../constants';
import {
  Arrival,
  ArrivalBoardResponse,
  ApiError,
  Departure,
  DepartureBoardResponse,
  TravelTimeCalculation,
  VehiclePosition,
} from '../types';
import { logger } from '../utils/logger';

type BoardMode = 'departures' | 'arrivals';
type Direction = 'to-masarykovo' | 'to-rez' | 'to-kobylisy' | 'to-husinec';

interface BoardQuery {
  stopPlaceId: string;
  lineId: string;
  limit?: number;
  direction?: string;
  mode?: BoardMode;
  useCache?: boolean;
  targetDateTime?: Date | null;
}

interface BoardApiItem {
  route?: { short_name?: string; type?: number };
  trip?: { id?: string; headsign?: string };
  stop?: { platform_code?: string | null };
  delay?: { minutes?: number | null };
  departure_timestamp?: { scheduled?: string; predicted?: string };
  arrival_timestamp?: { scheduled?: string; predicted?: string };
}

interface BoardApiResponse {
  departures?: BoardApiItem[];
  cachedAt?: number;
}

const usesProxy = !import.meta.env.DEV || API_BASE_URL.startsWith('/');
// Oldest x-sw-cache-date seen since the last getAllDepartures start: the service worker answered from its cache (offline).
// ponytail: module-level, a concurrent travel-time lookup can also set it; only ever while offline, so harmless.
let swCachedAt: number | null = null;
const inflightRequests = new Map<string, Promise<BoardApiResponse>>();

const getBoardJson = (params: Record<string, string | number>): Promise<BoardApiResponse> => {
  const url = new URL(`${API_BASE_URL}/departureboards`, window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.append(key, String(value));
  }

  // Share identical in-flight requests (parallel travel-time lookups hit the same URL) to stay under the API rate limit
  const key = url.toString();
  const pending = inflightRequests.get(key);
  if (pending) return pending;

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (API_KEY && !usesProxy) {
    headers['X-Access-Token'] = API_KEY;
  }

  const request = fetch(url, { headers, signal: AbortSignal.timeout(API_REQUEST_TIMEOUT) })
    .then((response) => {
      if (!response.ok) {
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      }
      const cachedAt = Number(response.headers.get('x-sw-cache-date'));
      if (cachedAt) swCachedAt = Math.min(swCachedAt ?? cachedAt, cachedAt);
      return response.json().then((json: BoardApiResponse) => (cachedAt ? { ...json, cachedAt } : json));
    })
    .finally(() => inflightRequests.delete(key));
  inflightRequests.set(key, request);
  return request;
};

const boardCache = new Map<string, { expiresAt: number; data: BoardApiResponse }>();

// Test helper to clear cache between tests
export const __clearCacheForTesting = () => {
  boardCache.clear();
  inflightRequests.clear();
};

// ROUTES derived from BOARD_CONFIG for backward compatibility
const ROUTES = {
  rezToMasarykovo: { stopPlaceId: BOARD_CONFIG.trainToPrague.stopId, lineId: BOARD_CONFIG.trainToPrague.lineIds[0], direction: BOARD_CONFIG.trainToPrague.direction as Direction },
  masarykovoToRez: { stopPlaceId: BOARD_CONFIG.trainFromPrague.stopId, lineId: BOARD_CONFIG.trainFromPrague.lineIds[0], direction: BOARD_CONFIG.trainFromPrague.direction as Direction },
  husinecsToKobylisy: { stopPlaceId: BOARD_CONFIG.busToPrague.stopId, lineId: BOARD_CONFIG.busToPrague.lineIds[0], direction: BOARD_CONFIG.busToPrague.direction as Direction },
  kobylisyToHusinec: { stopPlaceId: BOARD_CONFIG.busFromPrague.stopId, lineId: BOARD_CONFIG.busFromPrague.lineIds[0], direction: BOARD_CONFIG.busFromPrague.direction as Direction },
} as const;

const VALID_STOP_IDS: Set<string> = new Set(Object.values(STOPS));
const VALID_LINE_IDS: Set<string> = new Set(["S4", "371"]);
const VALID_DIRECTIONS: Set<string> = new Set(["to-masarykovo", "to-rez", "to-kobylisy", "to-husinec"]);

const validateBoardQuery = (stopPlaceId: string, lineId: string, limit?: number, direction?: string): void => {
  if (!VALID_STOP_IDS.has(stopPlaceId)) {
    throw new Error(`Invalid stopPlaceId: ${stopPlaceId}`);
  }
  if (!VALID_LINE_IDS.has(lineId)) {
    throw new Error(`Invalid lineId: ${lineId}`);
  }
  if (limit !== undefined && (limit < 1 || limit > 200 || !Number.isInteger(limit))) {
    throw new Error(`Invalid limit: ${limit}`);
  }
  if (direction !== undefined && !VALID_DIRECTIONS.has(direction)) {
    throw new Error(`Invalid direction: ${direction}`);
  }
};

const getCacheKey = ({ stopPlaceId, lineId, direction, mode = 'departures', limit }: Required<Pick<BoardQuery, 'stopPlaceId' | 'lineId'>> & Pick<BoardQuery, 'direction' | 'mode' | 'limit'>) =>
  `${mode}:${stopPlaceId}:${lineId}:${direction ?? 'all'}:${limit}`;

const isTrain = (item: BoardApiItem) => item.route?.type === 2;

const normalizeDeparture = (item: BoardApiItem, boardDirection?: string): Departure => ({
  id: item.trip?.id ?? `dep-${item.route?.short_name ?? 'unknown'}-${item.departure_timestamp?.scheduled ?? Date.now()}`,
  scheduledTime: item.departure_timestamp?.scheduled ?? item.departure_timestamp?.predicted ?? new Date().toISOString(),
  predictedTime: item.departure_timestamp?.predicted,
  delay: item.delay?.minutes ?? 0,
  line: item.route?.short_name ?? 'N/A',
  direction: item.trip?.headsign ?? 'N/A',
  mode: isTrain(item) ? 'train' : 'bus',
  platform: item.stop?.platform_code ?? null,
  routeId: item.route?.short_name ?? 'N/A',
  tripId: item.trip?.id ?? 'N/A',
  boardDirection,
});

const normalizeArrival = (item: BoardApiItem): Arrival => ({
  id: item.trip?.id ?? `arr-${item.route?.short_name ?? 'unknown'}-${item.arrival_timestamp?.scheduled ?? Date.now()}`,
  scheduledTime: item.arrival_timestamp?.scheduled ?? item.arrival_timestamp?.predicted ?? new Date().toISOString(),
  predictedTime: item.arrival_timestamp?.predicted,
  delay: item.delay?.minutes ?? 0,
  line: item.route?.short_name ?? 'N/A',
  direction: item.trip?.headsign ?? 'N/A',
  mode: isTrain(item) ? 'train' : 'bus',
  platform: item.stop?.platform_code ?? null,
  routeId: item.route?.short_name ?? 'N/A',
  tripId: item.trip?.id ?? 'N/A',
});

/**
 * Fallback headsign matching — používá se pokud API nefiltruje dostatečně přes routeId/lineId.
 * Konfigurace headsign patterns je v BOARD_CONFIG (constants.ts).
 * Pokud API začne podporovat server-side direction filtering, tuto funkci lze odstranit.
 */
const matchesDirection = (item: BoardApiItem, direction?: string) => {
  if (!direction) return true;

  const boardConfig = Object.values(BOARD_CONFIG).find((cfg) => cfg.direction === direction);
  if (!boardConfig) return true;

  const headsign = item.trip?.headsign ?? '';
  const { include, exclude } = boardConfig.headsignPatterns;

  const matchesInclude = include.length === 0 || include.some((pattern) => headsign.includes(pattern));
  const matchesExclude = exclude.length > 0 && exclude.some((pattern) => headsign.includes(pattern));

  return matchesInclude && !matchesExclude;
};

const fetchBoard = async ({
  stopPlaceId,
  lineId,
  limit = 3,
  direction,
  mode = 'departures',
  useCache = true,
  targetDateTime = null,
}: BoardQuery): Promise<BoardApiItem[]> => {
  validateBoardQuery(stopPlaceId, lineId, limit, direction);
  const cacheKey = getCacheKey({ stopPlaceId, lineId, direction, mode, limit });
  const now = Date.now();
  const isScheduled = targetDateTime !== null;

  if (useCache && !isScheduled) {
    const cached = boardCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.data.departures ?? [];
    }
  }

  const params: Record<string, string | number> = {
    'ids[]': stopPlaceId,
    // ponytail: upstream limit applies before the line/direction filter; at busy stops a full 50-item
    // response could leave < 3 matches. Raise to 100-200 (proxy max 200) or paginate if boards come up short.
    limit: isScheduled ? 200 : 50,
    minutesAfter: 240,
    mode,
    order: 'real',
  };

  if (isScheduled) {
    const offsetMinutes = Math.floor((targetDateTime.getTime() - now) / 60000);
    params.minutesBefore = -offsetMinutes;
    params.minutesAfter = offsetMinutes + 240;
  }

  const data = await getBoardJson(params);

  const boardConfig = direction
    ? Object.values(BOARD_CONFIG).find((cfg) => cfg.direction === direction)
    : undefined;
  const allowedLineIds = boardConfig ? boardConfig.lineIds : [lineId];

  let filtered = (data.departures ?? [])
    .filter((item) => allowedLineIds.includes(item.route?.short_name ?? ''))
    .filter((item) => matchesDirection(item, direction));

  if (isScheduled) {
    const windowStart = targetDateTime.getTime();
    const windowEnd = targetDateTime.getTime() + 4 * 60 * 60000;
    filtered = filtered.filter((item) => {
      const depTime = new Date(
        item.departure_timestamp?.predicted ?? item.departure_timestamp?.scheduled ?? '',
      ).getTime();
      return depTime >= windowStart && depTime <= windowEnd;
    });
  }

  filtered = filtered.slice(0, limit);

  // Always store fresh live data, also when the read bypassed the cache (not SW-cached offline data)
  if (!isScheduled && !data.cachedAt) {
    boardCache.set(cacheKey, {
      expiresAt: now + BOARD_CACHE_TTL,
      data: { departures: filtered },
    });
  }

  return filtered;
};

const toApiError = (error: unknown): ApiError => {
  const status = (error as { status?: number } | null)?.status;

  if (status === 401 || status === 403) {
    return {
      status,
      message: usesProxy
        ? 'PID API odmítlo požadavek. Zkontroluj PID_API_KEY na serveru nebo ve Vite proxy.'
        : 'PID API odmítlo klíč. Zkontroluj VITE_PID_API_KEY.',
    };
  }

  return {
    status,
    message: 'Nepodařilo se načíst data z PID API.',
  };
};

export const getDepartures = async (
  stopPlaceId: string,
  lineId: string,
  limit = 3,
  direction?: string,
  targetDateTime?: Date | null,
  useCache = true,
): Promise<DepartureBoardResponse> => {
  try {
    const items = await fetchBoard({ stopPlaceId, lineId, limit, direction, mode: 'departures', targetDateTime, useCache });
    return { departures: items.map((item) => normalizeDeparture(item, direction)) };
  } catch (error) {
    logger.error('Failed to load departures', error);
    throw toApiError(error);
  }
};

export const getArrivals = async (
  stopPlaceId: string,
  lineId: string,
  limit = 3,
  direction?: string,
): Promise<ArrivalBoardResponse> => {
  try {
    const items = await fetchBoard({ stopPlaceId, lineId, limit, direction, mode: 'arrivals' });
    return { arrivals: items.map(normalizeArrival) };
  } catch (error) {
    logger.error('Failed to load arrivals', error);
    throw toApiError(error);
  }
};

export const getAllDepartures = async (targetDateTime?: Date | null, pragueStation: PragueStation = 'masarykovo', useCache = true) => {
  const perBoardLimit = targetDateTime ? 6 : 3;
  const fromPragueStopId = pragueStation === 'bubny' ? STOPS.BUBNY : STOPS.MASARYKOVO;
  swCachedAt = null;

  // Start Bubny hint check in parallel when Masarykovo is selected (always with cache)
  const bubnyHintPromise = pragueStation === 'masarykovo'
    ? getDepartures(STOPS.BUBNY, ROUTES.masarykovoToRez.lineId, perBoardLimit, ROUTES.masarykovoToRez.direction, targetDateTime, true).catch(() => null)
    : null;

  // allSettled: one failed board (e.g. Bubny 502) must not hide the others; throw only when all fail
  const results = await Promise.allSettled([
    getDepartures(ROUTES.rezToMasarykovo.stopPlaceId, ROUTES.rezToMasarykovo.lineId, perBoardLimit, ROUTES.rezToMasarykovo.direction, targetDateTime, useCache),
    getDepartures(fromPragueStopId, ROUTES.masarykovoToRez.lineId, perBoardLimit, ROUTES.masarykovoToRez.direction, targetDateTime, useCache),
    getDepartures(ROUTES.husinecsToKobylisy.stopPlaceId, ROUTES.husinecsToKobylisy.lineId, perBoardLimit, ROUTES.husinecsToKobylisy.direction, targetDateTime, useCache),
    getDepartures(ROUTES.kobylisyToHusinec.stopPlaceId, ROUTES.kobylisyToHusinec.lineId, perBoardLimit, ROUTES.kobylisyToHusinec.direction, targetDateTime, useCache),
  ]);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length === results.length) {
    // Prefer 429 from any board so the hook shows the rate-limit message
    const reason = failed.find((r) => (r.reason as ApiError | null)?.status === 429)?.reason ?? failed[0].reason;
    logger.error('Failed to load all departures', reason);
    throw toApiError(reason);
  }

  const [rezToMasarykovo, masarykovoToRez, husinecsToKobylisy, kobylisyToHusinec] = results.map(
    (r): DepartureBoardResponse => r.status === 'fulfilled'
      ? r.value
      : { departures: [], error: toApiError(r.reason).message },
  );

  // Evaluate Bubny hint flag only when Masarykovo board is empty
  if (bubnyHintPromise && masarykovoToRez.departures.length === 0 && !masarykovoToRez.error) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), 1500);
    });

    const bubnyBoard = await Promise.race([bubnyHintPromise, timeoutPromise]);
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }

    if (bubnyBoard && bubnyBoard.departures.length > 0) {
      masarykovoToRez.bubnyHasTrains = true;
    }
  }

  return {
    rezToMasarykovo,
    masarykovoToRez,
    husinecsToKobylisy,
    kobylisyToHusinec,
    // Set when the service worker served cached data (offline): time of that last successful fetch
    offlineSince: swCachedAt as number | null,
  };
};

const getActualTime = (isoTime: string, delay?: number | null) => {
  const date = new Date(isoTime);
  return delay && delay > 0 ? new Date(date.getTime() + delay * 60_000) : date;
};

const getFallbackTravelTime = (departureStopId: string, arrivalStopId: string, lineId: string) => {
  if (lineId !== '371') return null;
  if (departureStopId === STOPS.KOBYLISY && arrivalStopId === STOPS.HUSINEC_REZ) return 20;
  if (departureStopId === STOPS.HUSINEC_REZ && arrivalStopId === STOPS.KOBYLISY) return 23;
  return 20;
};

export const calculateTravelTime = async (
  departureStopId: string,
  arrivalStopId: string,
  lineId: string,
  direction?: string,
): Promise<TravelTimeCalculation[]> => {
  try {
    const [departuresResponse, arrivalsResponse] = await Promise.all([
      getDepartures(departureStopId, lineId, 20, direction),
      getArrivals(arrivalStopId, lineId, 20, direction),
    ]);

    const departures = departuresResponse.departures;
    const arrivals = arrivalsResponse.arrivals;

    if (!arrivals.length) {
      const fallbackDuration = getFallbackTravelTime(departureStopId, arrivalStopId, lineId);
      if (fallbackDuration === null) {
        return [];
      }

      return [{
        tripId: `fallback_${lineId}`,
        line: lineId,
        mode: lineId === 'S4' ? 'train' : 'bus',
        duration: fallbackDuration,
        isRealTime: false,
        fallbackUsed: true,
        calculatedAt: new Date(),
        departureTime: new Date(),
        arrivalTime: new Date(Date.now() + fallbackDuration * 60_000),
        sampleCount: 1,
      }];
    }

    const tripDurations = departures.flatMap((departure) => {
      const arrival = arrivals.find((item) => item.tripId === departure.tripId);
      if (!arrival) return [];

      const departureTime = getActualTime(departure.scheduledTime, departure.delay);
      const arrivalTime = getActualTime(arrival.scheduledTime, arrival.delay);
      const duration = Math.round((arrivalTime.getTime() - departureTime.getTime()) / 60_000);

      if (duration <= 0 || duration >= 180) {
        return [];
      }

      return [{
        tripId: departure.tripId,
        line: departure.line,
        mode: departure.mode,
        duration,
        isRealTime: true,
        fallbackUsed: false,
        calculatedAt: new Date(),
        departureTime,
        arrivalTime,
        delay: departure.delay ?? 0,
      } satisfies TravelTimeCalculation];
    });

    if (!tripDurations.length) {
      return [];
    }

    const durations = tripDurations.map((item) => item.duration);
    const averageDuration = Math.round(durations.reduce((sum, duration) => sum + duration, 0) / durations.length);

    return [
      ...tripDurations,
      {
        tripId: `average_${lineId}`,
        line: lineId,
        mode: lineId === 'S4' ? 'train' : 'bus',
        duration: averageDuration,
        isRealTime: true,
        fallbackUsed: false,
        calculatedAt: new Date(),
        sampleCount: durations.length,
        minDuration: Math.min(...durations),
        maxDuration: Math.max(...durations),
      },
    ];
  } catch (error) {
    logger.error('Failed to calculate travel time', error);

    const fallback = TRAVEL_TIMES[lineId === 'S4' ? 'train' : 'bus'];
    return fallback
      ? [{
          tripId: `fallback_${lineId}`,
          line: lineId,
          mode: lineId === 'S4' ? 'train' : 'bus',
          duration: fallback,
          isRealTime: false,
          fallbackUsed: true,
          calculatedAt: new Date(),
          sampleCount: 1,
        }]
      : [];
  }
};

// ponytail: always the same-origin serverless proxy; the Vite dev proxy rewrites /api to Golemio, so use `npm run dev:worker` locally.
export const getVehiclePosition = async (tripId: string): Promise<VehiclePosition | null> => {
  const response = await fetch(`/api/vehicleposition?tripId=${encodeURIComponent(tripId)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as { position: VehiclePosition | null };
  return data.position;
};
