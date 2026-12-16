import { SkeletonBox } from '@/components/ui';
import { useDriverWalletStore } from '@/state';
import { useFocusEffect } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import React, { useCallback } from 'react';
import { ScrollView, Text, View } from 'react-native';

// Horizontally-scrolling chip — distinct in shape and purpose from the
// shared StatsCard (a flex-1 grid tile): named StatChip so it no longer
// reads as a second, competing "stat card" implementation.
const StatChip = ({
    label,
    value,
    subValue,
    highlight = false,
    isLoading = false,
}: { label: string, value: string, subValue?: string, highlight?: boolean, isLoading?: boolean }) => (
    <View className={`p-4 rounded-xl min-w-[120px] mr-3 border ${highlight ? 'bg-primary border-primary' : 'bg-white border-gray-100 shadow-sm'}`}>
        <Text className={`text-xs mb-1 ${highlight ? 'text-white/70' : 'text-secondary'}`}>{label}</Text>
        {isLoading ? (
            <SkeletonBox width={70} height={20} style={{ marginBottom: 6 }} />
        ) : (
            <Text className={`text-xl font-bold mb-1 ${highlight ? 'text-white' : 'text-primary'}`}>{value}</Text>
        )}
        {subValue && (
            <Text className={`text-[10px] ${highlight ? 'text-white/60' : 'text-success'}`}>{subValue}</Text>
        )}
    </View>
);

export const DashboardStats = () => {
    const { todayEarnings, totalTripsToday, availableBalance, isLoading, hasLoaded, fetchWallet } = useDriverWalletStore(
    useShallow((s) => ({
        todayEarnings: s.todayEarnings,
        totalTripsToday: s.totalTripsToday,
        availableBalance: s.availableBalance,
        isLoading: s.isLoading,
        hasLoaded: s.hasLoaded,
        fetchWallet: s.fetchWallet,
    })),
  );

    // Refresh on every focus (not just mount) so a service-credit recharge or
    // a trip completed elsewhere shows up without a manual pull.
    useFocusEffect(
        useCallback(() => {
            void fetchWallet();
        }, [fetchWallet])
    );

    const showSkeleton = isLoading && !hasLoaded;

    return (
        <View className="mb-4">
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 20 }}>
                {/* Balance Card (Highlighted) -- available service credits, not earnings */}
                <StatChip
                    label="SERVICE CREDITS"
                    value={`K${availableBalance.toFixed(2)}`}
                    subValue="Available balance"
                    highlight
                    isLoading={showSkeleton}
                />

                {/* Today's Earnings */}
                <StatChip
                    label="EARNINGS TODAY"
                    value={`K${todayEarnings.toFixed(2)}`}
                    subValue="Trip fares"
                    isLoading={showSkeleton}
                />

                {/* Trips Today */}
                <StatChip
                    label="TRIPS TODAY"
                    value={totalTripsToday.toString()}
                    subValue="Completed"
                    isLoading={showSkeleton}
                />
            </ScrollView>
        </View>
    );
};
