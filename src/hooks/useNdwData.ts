import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChargingAnalyticsResponse,
  NdwChargingProperties,
  NdwGeoJsonCollection,
  NdwScope,
  NdwStatusResponse,
} from '../types/ndw';

const EMPTY_CHARGING: NdwGeoJsonCollection<NdwChargingProperties> = {
  type: 'FeatureCollection',
  features: [],
};

export interface UseNdwDataResult {
  status: NdwStatusResponse | null;
  charging: NdwGeoJsonCollection<NdwChargingProperties>;
  analytics: ChargingAnalyticsResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  lastSyncedAt: string | null;
  refreshNow: () => Promise<void>;
}

export function useNdwData(
  scope: NdwScope,
  options?: {
    getAccessToken?: () => Promise<string | null>;
    onScopeUnauthorized?: () => void;
  }
): UseNdwDataResult {
  const [status, setStatus] = useState<NdwStatusResponse | null>(null);
  const [charging, setCharging] =
    useState<NdwGeoJsonCollection<NdwChargingProperties>>(EMPTY_CHARGING);
  const [analytics, setAnalytics] = useState<ChargingAnalyticsResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const lastUpdatedRef = useRef<string | null>(null);
  const prevScopeRef = useRef<NdwScope>(scope);
  const getAccessTokenRef = useRef(options?.getAccessToken);
  const onScopeUnauthorizedRef = useRef(options?.onScopeUnauthorized);
  getAccessTokenRef.current = options?.getAccessToken;
  onScopeUnauthorizedRef.current = options?.onScopeUnauthorized;

  const fetchAll = useCallback(
    async (forceLayers = false) => {
      try {
        const scopeChanged = prevScopeRef.current !== scope;
        if (scopeChanged) {
          prevScopeRef.current = scope;
          forceLayers = true;
        }

        const qs = `scope=${scope}`;
        let authHeaders: Record<string, string> | undefined;
        if (scope === 'all' && getAccessTokenRef.current) {
          const token = await getAccessTokenRef.current();
          if (!token) {
            onScopeUnauthorizedRef.current?.();
            return;
          }
          authHeaders = { Authorization: `Bearer ${token}` };
        }

        const [statusRes, analyticsRes] = await Promise.all([
          fetch('/api/ndw/status.json', { cache: 'no-store' }),
          fetch('/api/ndw/charging/analytics', { cache: 'no-store' }),
        ]);

        if (!statusRes.ok) {
          throw new Error(`Status HTTP ${statusRes.status}`);
        }
        const statusJson = (await statusRes.json()) as NdwStatusResponse;
        setStatus(statusJson);

        if (analyticsRes.ok) {
          const analyticsJson = (await analyticsRes.json()) as ChargingAnalyticsResponse;
          setAnalytics(analyticsJson);
        }

        const layerUpdated = statusJson.layers.charging.updated;
        const shouldFetchLayer =
          forceLayers ||
          lastUpdatedRef.current === null ||
          (layerUpdated !== null && lastUpdatedRef.current !== layerUpdated);

        if (shouldFetchLayer && statusJson.layers.charging.ready) {
          const res = await fetch(`/api/ndw/charging.geojson?${qs}`, {
            cache: 'no-store',
            headers: authHeaders,
          });
          if (res.status === 401 || res.status === 403) {
            if (scope === 'all') {
              onScopeUnauthorizedRef.current?.();
              return;
            }
          } else if (res.ok) {
            const fc = (await res.json()) as NdwGeoJsonCollection<NdwChargingProperties>;
            setCharging(fc);
            lastUpdatedRef.current = layerUpdated;
          }
        }

        setLastSyncedAt(new Date().toISOString());
        setError(null);
      } catch (err: any) {
        setError(err?.message || 'Kan actuele NDW laadpalen niet ophalen');
      } finally {
        setIsLoading(false);
      }
    },
    [scope]
  );

  // Initial load + scope changes
  useEffect(() => {
    void fetchAll(true);
  }, [fetchAll]);

  // Poll every 30s (fast 3s warm-up until ready)
  useEffect(() => {
    const isReady = status?.layers?.charging?.ready ?? false;
    const intervalMs = isReady ? 30_000 : 3_000;
    const id = setInterval(() => {
      void fetchAll(false);
    }, intervalMs);
    return () => clearInterval(id);
  }, [fetchAll, status]);

  const refreshNow = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await fetch('/api/ndw/refresh', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 900));
      await fetchAll(true);
    } finally {
      setIsRefreshing(false);
    }
  }, [fetchAll]);

  return {
    status,
    charging,
    analytics,
    isLoading,
    isRefreshing,
    error,
    lastSyncedAt,
    refreshNow,
  };
}
