import {
  fetchDriverWallet,
  lusakaDateKey,
  lusakaTodayKey,
  lusakaWeekStartKey,
} from '@/features/driver/services/wallet';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export interface TripReceipt {
    id: string;
    tripId: string;
    customerName: string;
    pickupAddress: string;
    destinationAddress: string;
    distance: number;
    duration: number;
    waitingDuration?: number;
    totalFare: number;
    timestamp: string; // ISO string
    breakdown: {
        baseFare: number;
        distanceFare: number;
        timeFare: number;
        waitingFare: number;
    };
}

interface WalletState {
    // Service credits -- what the server charges service fees against, never
    // trip earnings or cash in hand.
    availableBalance: number;
    /** From the backend's get_minimum_service_credit_balance(), never hardcoded. */
    minimumBalance: number;

    // Earnings -- the driver's gross trip earnings (passenger fare), from
    // completed orders, never net of the service fee.
    todayEarnings: number;
    weekEarnings: number;
    totalTripsToday: number;
    totalTripsWeek: number;
    /** Lusaka-local calendar date (YYYY-MM-DD) -> total fare that day, for the last 7 days. */
    dailyEarnings: Record<string, number>;

    // Recent completed trips, newest first.
    transactions: TripReceipt[];

    // Load state -- lets the UI tell "still loading" apart from "genuinely
    // zero" and from "failed to load".
    isLoading: boolean;
    hasLoaded: boolean;
    hasError: boolean;

    reset: () => void; // Clear all data (logout)
    // Syncs balance/minimum/earnings/transactions from InsForge (drivers.service_credit_balance,
    // get_minimum_service_credit_balance(), and completed orders) -- the source of truth.
    fetchWallet: () => Promise<void>;
}

const initialWalletData = {
    availableBalance: 0,
    minimumBalance: 0,
    todayEarnings: 0,
    weekEarnings: 0,
    totalTripsToday: 0,
    totalTripsWeek: 0,
    dailyEarnings: {} as Record<string, number>,
    transactions: [] as TripReceipt[],
};

export const useDriverWalletStore = create<WalletState>()(
    persist(
        (set) => ({
            ...initialWalletData,
            isLoading: false,
            hasLoaded: false,
            hasError: false,

            reset: () => {
                set({ ...initialWalletData, isLoading: false, hasLoaded: false, hasError: false });
            },

            fetchWallet: async () => {
                set({ isLoading: true });

                const wallet = await fetchDriverWallet();
                if (!wallet) {
                    set({ isLoading: false, hasLoaded: true, hasError: true });
                    return;
                }

                const dailyEarnings: Record<string, number> = {};
                for (const trip of wallet.completedTrips) {
                    const key = lusakaDateKey(new Date(trip.completed_at));
                    dailyEarnings[key] = (dailyEarnings[key] ?? 0) + (Number(trip.fare_amount) || 0);
                }

                const todayKey = lusakaTodayKey();
                const weekStartKey = lusakaWeekStartKey();

                const todayEarnings = dailyEarnings[todayKey] ?? 0;
                let totalTripsToday = 0;
                let totalTripsWeek = 0;
                let weekEarnings = 0;
                for (const trip of wallet.completedTrips) {
                    const key = lusakaDateKey(new Date(trip.completed_at));
                    if (key === todayKey) totalTripsToday += 1;
                    if (key >= weekStartKey) {
                        totalTripsWeek += 1;
                        weekEarnings += Number(trip.fare_amount) || 0;
                    }
                }

                const transactions: TripReceipt[] = wallet.completedTrips.map((trip) => ({
                    id: trip.id,
                    tripId: trip.id,
                    customerName: '',
                    pickupAddress: '',
                    destinationAddress: trip.dropoff_address ?? '',
                    distance: 0,
                    duration: 0,
                    totalFare: Number(trip.fare_amount) || 0,
                    timestamp: trip.completed_at,
                    breakdown: { baseFare: 0, distanceFare: 0, timeFare: 0, waitingFare: 0 },
                }));

                set({
                    availableBalance: wallet.serviceCreditBalance,
                    minimumBalance: wallet.minimumBalance,
                    todayEarnings,
                    weekEarnings,
                    totalTripsToday,
                    totalTripsWeek,
                    dailyEarnings,
                    transactions,
                    isLoading: false,
                    hasLoaded: true,
                    hasError: false,
                });
            },
        }),
        {
            name: 'driver-wallet-storage',
            storage: createJSONStorage(() => AsyncStorage),
            // v1 persisted availableBalance sourced from drivers.total_earnings and
            // transactions from earnings_transactions -- different semantics than
            // this version's service-credit balance / fare-sourced earnings, so
            // the old cache is discarded rather than reinterpreted.
            version: 2,
            partialize: (state) => ({
                availableBalance: state.availableBalance,
                minimumBalance: state.minimumBalance,
                todayEarnings: state.todayEarnings,
                weekEarnings: state.weekEarnings,
                totalTripsToday: state.totalTripsToday,
                totalTripsWeek: state.totalTripsWeek,
                dailyEarnings: state.dailyEarnings,
                transactions: state.transactions,
            }),
            migrate: () =>
                ({ ...initialWalletData, isLoading: false, hasLoaded: false, hasError: false }) as WalletState,
        }
    )
);
