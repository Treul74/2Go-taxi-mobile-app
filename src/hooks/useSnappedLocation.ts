import { getHex9 } from '@/core/spatialEngine';
import { calculateDistanceMeters } from '@/lib/distance';
import { nearestRoad } from '@/lib/google';
import type { Location } from '@/types';
import { useEffect, useRef, useState } from 'react';
import { useCurrentLocation } from './useCurrentLocation';

/** Snap again once the raw fix is this far (m) from the last snapped one... */
const SNAP_MIN_DISTANCE_METERS = 20;
/** ...or, for smaller moves, no sooner than this many ms (and only past SNAP_MIN_JITTER_METERS). */
const SNAP_MIN_INTERVAL_MS = 10000;
const SNAP_MIN_JITTER_METERS = 5;

/**
 * Hook that provides a road-snapped version of the user's current location
 * Optimized for display on maps to ensure marker sits on actual roads.
 *
 * Roads API requests are throttled: a fix only triggers a new snap when the
 * device has really moved (see the constants above); otherwise the previous
 * snapped point is kept. `nearestRoad` also caches/de-duplicates requests.
 */
export function useSnappedLocation(enabled: boolean = true) {
    const { location: rawLocation, loading, error, ...rest } = useCurrentLocation();
    const [snappedLocation, setSnappedLocation] = useState<Location | null>(null);
    const [isSnapping, setIsSnapping] = useState(false);
    const lastSnap = useRef<{ latitude: number; longitude: number; at: number } | null>(null);
    // Only the newest request may apply its result; unmount invalidates all.
    const latestRequest = useRef(0);

    useEffect(() => {
        return () => {
            latestRequest.current = -1;
        };
    }, []);

    useEffect(() => {
        if (!rawLocation) {
            lastSnap.current = null;
            setSnappedLocation(null);
            return;
        }

        if (!enabled) {
            lastSnap.current = null;
            setSnappedLocation(rawLocation);
            return;
        }

        const previous = lastSnap.current;
        if (previous) {
            const moved = calculateDistanceMeters(
                previous.latitude,
                previous.longitude,
                rawLocation.latitude,
                rawLocation.longitude
            );
            const elapsed = Date.now() - previous.at;
            const shouldSnap =
                moved >= SNAP_MIN_DISTANCE_METERS ||
                (elapsed >= SNAP_MIN_INTERVAL_MS && moved >= SNAP_MIN_JITTER_METERS);
            if (!shouldSnap) return;
        }

        const requestId = ++latestRequest.current;
        const isStale = () => latestRequest.current !== requestId;
        lastSnap.current = {
            latitude: rawLocation.latitude,
            longitude: rawLocation.longitude,
            at: Date.now(),
        };

        async function performSnapping() {
            if (!rawLocation) return;
            setIsSnapping(true);
            try {
                const snapped = await nearestRoad({
                    latitude: rawLocation.latitude,
                    longitude: rawLocation.longitude
                });
                if (isStale()) return;
                if (snapped) {
                    // Recalculate hex9 for the snapped coordinates
                    const hex9 = getHex9(snapped.latitude, snapped.longitude);

                    setSnappedLocation({
                        latitude: snapped.latitude,
                        longitude: snapped.longitude,
                        address: rawLocation.address,
                        hex9,
                    });
                } else {
                    setSnappedLocation(rawLocation);
                }
            } catch (err) {
                if (isStale()) return;
                console.error('Failed to snap location to road:', err);
                setSnappedLocation(rawLocation);
            } finally {
                if (!isStale()) setIsSnapping(false);
            }
        }

        performSnapping();
    }, [rawLocation, enabled]);

    return {
        location: snappedLocation,
        rawLocation,
        loading: loading || isSnapping,
        error,
        ...rest,
    };
}
