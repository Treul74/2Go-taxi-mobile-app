import { Card, SkeletonBox } from '@/components/ui';
import { StatsRow } from '@/features/driver/components';
import {
    lusakaDateKeyDaysAgo,
    lusakaDateKeyToDisplay,
    lusakaTodayKey,
} from '@/features/driver/services/wallet';
import { useFocusEffect } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { useDriverStore, useDriverWalletStore } from '@/state';
import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export function WalletScreen() {
    const [activeTab, setActiveTab] = useState<'wallet' | 'dashboard'>('wallet');
    const { stats, fetchPerformanceStats } = useDriverStore(
        useShallow((s) => ({ stats: s.stats, fetchPerformanceStats: s.fetchPerformanceStats })),
    );
    const {
        availableBalance,
        minimumBalance,
        todayEarnings,
        weekEarnings,
        totalTripsToday,
        totalTripsWeek,
        dailyEarnings,
        transactions,
        isLoading,
        hasLoaded,
        hasError,
        fetchWallet,
    } = useDriverWalletStore(
        useShallow((s) => ({
            availableBalance: s.availableBalance,
            minimumBalance: s.minimumBalance,
            todayEarnings: s.todayEarnings,
            weekEarnings: s.weekEarnings,
            totalTripsToday: s.totalTripsToday,
            totalTripsWeek: s.totalTripsWeek,
            dailyEarnings: s.dailyEarnings,
            transactions: s.transactions,
            isLoading: s.isLoading,
            hasLoaded: s.hasLoaded,
            hasError: s.hasError,
            fetchWallet: s.fetchWallet,
        })),
    );

    // Both tabs' data refreshes on every focus (not just mount), so a
    // service-credit recharge, a new rating, or a trip completed elsewhere
    // never shows stale numbers when the driver reopens this screen.
    useFocusEffect(
        useCallback(() => {
            void fetchWallet();
            void fetchPerformanceStats();
        }, [fetchWallet, fetchPerformanceStats])
    );

    const todayKey = useMemo(() => lusakaTodayKey(), []);
    const [selectedDateKey, setSelectedDateKey] = useState(todayKey);

    const calendarDays = useMemo(() => {
        const maxDays = 7;
        const days = Array.from({ length: maxDays }, (_, i) => {
            const dateKey = lusakaDateKeyDaysAgo(maxDays - 1 - i);
            const { dayLabel, dayNum } = lusakaDateKeyToDisplay(dateKey);
            const earnings = dailyEarnings[dateKey] ?? 0;
            return { dateKey, dayLabel, dayNum, earnings, isToday: dateKey === todayKey };
        });

        const maxDailyEarn = Math.max(0, ...days.map((d) => d.earnings));

        return days.map((d) => ({
            ...d,
            barHeight: maxDailyEarn > 0 ? (d.earnings / maxDailyEarn) * 20 : 2,
        }));
    }, [dailyEarnings, todayKey]);

    const selectedDayLabel = useMemo(() => {
        if (selectedDateKey === todayKey) return "Today's Earnings";
        const { dayLabel, dayNum } = lusakaDateKeyToDisplay(selectedDateKey);
        return `Earnings — ${dayLabel} ${dayNum}`;
    }, [selectedDateKey, todayKey]);

    const selectedDayEarnings = dailyEarnings[selectedDateKey] ?? 0;

    const formatCurrency = (val: number) => `ZMW ${val.toFixed(2)}`;

    const isFirstLoad = isLoading && !hasLoaded;
    const showError = hasError && !hasLoaded;
    const isBalanceLow = hasLoaded && availableBalance < minimumBalance;

    return (
        <View className="flex-1 bg-background">
            <StatusBar barStyle="dark-content" />

            <SafeAreaView className="flex-1" edges={['top']}>
                {/* Fixed Header: Tab Switcher + Fixed Calendar */}
                <View className="bg-white border-b border-gray-100">
                    <View className="items-center px-5 pb-1 pt-4">
                        <View className="flex-row justify-center w-64">
                            <Pressable
                                onPress={() => setActiveTab('wallet')}
                                className={`flex-1 items-center pb-2 border-b-2 ${activeTab === 'wallet' ? 'border-accent' : 'border-transparent'}`}
                            >
                                <Text className={`font-bold ${activeTab === 'wallet' ? 'text-accent' : 'text-secondary/60'}`}>Wallet</Text>
                            </Pressable>
                            <Pressable
                                onPress={() => setActiveTab('dashboard')}
                                className={`flex-1 items-center pb-2 border-b-2 ${activeTab === 'dashboard' ? 'border-accent' : 'border-transparent'}`}
                            >
                                <Text className={`font-bold ${activeTab === 'dashboard' ? 'text-accent' : 'text-secondary/60'}`}>Dashboard</Text>
                            </Pressable>
                        </View>
                    </View>

                    {/* Fixed Calendar Strip (Only for Wallet tab) */}
                    {activeTab === 'wallet' && (
                        <View className="bg-white py-4 border-b border-gray-100">
                            <ScrollView
                                horizontal
                                showsHorizontalScrollIndicator={false}
                                className="px-5"
                                contentContainerStyle={{ paddingRight: 40 }}
                            >
                                <View className="flex-row items-end h-20 gap-4">
                                    {calendarDays.map((day) => (
                                        <Pressable key={day.dateKey} onPress={() => setSelectedDateKey(day.dateKey)}>
                                            <View className="items-center w-12">
                                                <Text className={`text-[10px] font-bold mb-1 ${day.earnings > 0 ? 'text-primary' : 'text-secondary/40'}`}>
                                                    {day.earnings > 0 ? day.earnings.toFixed(0) : ''}
                                                </Text>
                                                <View
                                                    style={{ height: Math.max(day.barHeight, 4), width: 8 }}
                                                    className={`rounded-full ${day.dateKey === selectedDateKey ? 'bg-accent' : 'bg-gray-200'}`}
                                                />
                                                <Text className={`text-[11px] font-medium mt-1 ${day.dateKey === selectedDateKey ? 'text-accent' : 'text-secondary'}`}>
                                                    {day.dayNum}
                                                </Text>
                                                <Text className={`text-[10px] uppercase font-bold ${day.dateKey === selectedDateKey ? 'text-accent' : 'text-secondary/60'}`}>
                                                    {day.dayLabel}
                                                </Text>
                                            </View>
                                        </Pressable>
                                    ))}
                                </View>
                            </ScrollView>
                        </View>
                    )}
                </View>

                {activeTab === 'wallet' ? (
                    <ScrollView
                        className="flex-1"
                        showsVerticalScrollIndicator={false}
                        contentContainerStyle={{ paddingBottom: 100 }}
                    >
                        {showError && (
                            <View className="px-5 mt-4">
                                <Card variant="default" padding="md" className="bg-white shadow-sm border-0">
                                    <View className="flex-row items-center justify-between">
                                        <Text className="text-error text-sm flex-1 mr-3">Couldn&apos;t load your wallet. Check your connection.</Text>
                                        <Pressable onPress={() => void fetchWallet()}>
                                            <Text className="text-accent font-bold text-sm">Retry</Text>
                                        </Pressable>
                                    </View>
                                </Card>
                            </View>
                        )}

                        {/* Selected-day Summary */}
                        <View className="px-5 mt-4">
                            <Card variant="default" padding="md" className="bg-white shadow-sm border-0">
                                <Text className="text-secondary font-bold uppercase tracking-wider text-[11px] mb-3">{selectedDayLabel}</Text>
                                <View className="flex-row justify-between items-center">
                                    <View>
                                        <Text className="text-secondary text-[11px]">Trip fares</Text>
                                        {isFirstLoad ? (
                                            <SkeletonBox width={90} height={24} style={{ marginTop: 4 }} />
                                        ) : (
                                            <Text className="text-primary font-bold text-xl">{formatCurrency(selectedDayEarnings)}</Text>
                                        )}
                                    </View>
                                    <Ionicons name="cash-outline" size={24} color="#00D26A" />
                                </View>
                            </Card>
                        </View>

                        {/* Balance Section */}
                        <View className="px-5 mt-4">
                            <StatsRow
                                left={{
                                    title: 'Minimum balance',
                                    value: formatCurrency(minimumBalance),
                                    subtitle: isBalanceLow ? 'Below minimum' : 'Safe',
                                    subtitleColor: isBalanceLow ? '#EF4444' : '#00D26A',
                                    icon: 'shield-checkmark',
                                    iconColor: isBalanceLow ? '#EF4444' : '#00D26A',
                                    isLoading: isFirstLoad,
                                }}
                                right={{
                                    title: 'Service credits',
                                    value: formatCurrency(availableBalance),
                                    icon: 'wallet-outline',
                                    iconColor: '#26344F',
                                    isLoading: isFirstLoad,
                                }}
                            />
                        </View>

                        {/* Recent Transactions */}
                        <View className="px-5 mt-6">
                            <Text className="text-primary font-bold text-lg mb-4">Recent transactions</Text>
                            {isFirstLoad ? (
                                [0, 1, 2].map((i) => (
                                    <View key={i} className="flex-row items-center py-4 border-b border-gray-50">
                                        <SkeletonBox width={40} height={40} borderRadius={20} />
                                        <View className="flex-1 ml-3">
                                            <SkeletonBox width="60%" height={12} borderRadius={4} />
                                        </View>
                                    </View>
                                ))
                            ) : transactions.length === 0 ? (
                                <Text className="text-secondary text-sm text-center py-6">
                                    {hasLoaded ? 'No completed trips in the last 7 days.' : ''}
                                </Text>
                            ) : (
                                transactions.map((t) => (
                                    <View key={t.id} className="flex-row items-center py-4 border-b border-gray-50">
                                        <View className="w-10 h-10 rounded-full items-center justify-center bg-success/10">
                                            <Ionicons name="car-outline" size={18} color="#00D26A" />
                                        </View>
                                        <View className="flex-1 ml-3">
                                            <Text className="text-primary font-bold text-sm tracking-tight">Completed trip</Text>
                                            <Text className="text-secondary text-[11px] mt-0.5">{t.destinationAddress || 'No address recorded'}</Text>
                                        </View>
                                        <Text className="font-bold text-sm text-success">+{formatCurrency(t.totalFare)}</Text>
                                    </View>
                                ))
                            )}
                        </View>
                    </ScrollView>
                ) : (
                    <ScrollView
                        className="flex-1"
                        showsVerticalScrollIndicator={false}
                        contentContainerStyle={{ paddingBottom: 100 }}
                    >
                        {/* Performance Header Summary */}
                        <View className="px-5 mt-6">
                            <Card variant="default" padding="lg" className="bg-white shadow-sm border-0">
                                <Text className="text-secondary font-bold uppercase tracking-wider text-[11px] mb-4">Today&apos;s Performance</Text>
                                <View className="flex-row justify-between mb-2">
                                    <View>
                                        <Text className="text-primary font-bold text-3xl">{totalTripsToday}</Text>
                                        <Text className="text-secondary text-xs">Trips completed</Text>
                                    </View>
                                    <View className="items-end">
                                        <Text className="text-accent font-bold text-3xl">{formatCurrency(todayEarnings)}</Text>
                                        <Text className="text-secondary text-xs">Today&apos;s Revenue</Text>
                                    </View>
                                </View>
                            </Card>
                        </View>

                        {/* Metrics Cards */}
                        <View className="px-5 mt-4">
                            <StatsRow
                                left={{
                                    title: 'Average Rating',
                                    value: stats.averageRating !== null ? stats.averageRating.toFixed(2) : '—',
                                    subtitle: stats.totalRatings > 0 ? `${stats.totalRatings} ratings` : 'No ratings yet',
                                    icon: 'star',
                                    iconColor: '#FFB800',
                                }}
                                right={{
                                    title: 'Acceptance Rate',
                                    value: stats.acceptanceRate !== null ? `${stats.acceptanceRate}%` : '—',
                                    subtitle: stats.eligibleOfferCount > 0 ? `${stats.eligibleOfferCount} requests` : 'No requests yet',
                                    icon: 'checkmark-circle',
                                    iconColor: '#FE5035',
                                }}
                            />
                        </View>

                        {/* Weekly Summary */}
                        <View className="px-5 mt-4">
                            <Card variant="default" padding="lg" className="bg-white shadow-sm border-0">
                                <View className="flex-row justify-between items-center mb-4">
                                    <Text className="text-secondary font-bold uppercase tracking-wider text-[11px]">This Week Summary</Text>
                                    <Ionicons name="calendar-outline" size={18} color="#26344F" />
                                </View>

                                <View className="flex-row border-t border-gray-50 pt-4">
                                    <View className="flex-1">
                                        <Text className="text-secondary text-xs mb-1">Weekly Trips</Text>
                                        <Text className="text-primary font-bold text-2xl">{totalTripsWeek}</Text>
                                    </View>
                                    <View className="flex-1 items-end">
                                        <Text className="text-secondary text-xs mb-1">Weekly Earnings</Text>
                                        <Text className="text-primary font-bold text-2xl">{formatCurrency(weekEarnings)}</Text>
                                    </View>
                                </View>
                            </Card>
                        </View>
                    </ScrollView>
                )}
            </SafeAreaView>
        </View>
    );
}
