import { colors } from '@/constants/theme';
import '@/lib/polyfills';
import { usePollWhileActive } from '@/hooks/usePollWhileActive';
import { useDriverStore, useMessagingStore } from '@/state';
import { Ionicons } from '@expo/vector-icons';
import { Tabs } from 'expo-router';
import React, { useCallback } from 'react';
import { Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const UNREAD_BADGE_POLL_MS = 15000;

export default function DriverTabLayout() {
    const unreadByOrder = useMessagingStore((state) => state.unreadByOrder);
    const loadUnreadSummary = useMessagingStore((state) => state.loadUnreadSummary);
    const refreshUnreadForOrder = useMessagingStore((state) => state.refreshUnreadForOrder);
    const openThreadId = useMessagingStore((state) => state.openThreadId);
    const totalUnread = Object.values(unreadByOrder).reduce((sum, count) => sum + count, 0);

    // A customer can only message the driver on a matched order, so the badge
    // is polled only while one is active (mirrors app/(customer)/(tabs)/_layout.tsx).
    const activeOrderId = useDriverStore((state) => (state.currentTrip ? state.currentTrip.id : null));

    // Unread badge: a lightweight order-id + unread-count summary only (no
    // participant details, no message history) once here and again whenever
    // the app returns to the foreground -- no polling while idle or without
    // an active order. The full conversation list is loaded separately, only
    // when the Messages tab itself is opened (see MessagesScreen.tsx).
    usePollWhileActive(loadUnreadSummary, null);

    // During an active trip, re-read only that order's unread count. Paused
    // while that order's chat is open (the chat screen polls it itself); the
    // poll restarts with an immediate refresh when the chat closes.
    const refreshActiveOrderUnread = useCallback(() => {
        if (activeOrderId) void refreshUnreadForOrder(activeOrderId);
    }, [activeOrderId, refreshUnreadForOrder]);
    usePollWhileActive(
        refreshActiveOrderUnread,
        UNREAD_BADGE_POLL_MS,
        activeOrderId !== null && openThreadId !== activeOrderId
    );

    const insets = useSafeAreaInsets();

    return (
        <Tabs
            screenOptions={{
                tabBarActiveTintColor: colors.accent,
                tabBarInactiveTintColor: colors.secondary,
                tabBarStyle: {
                    backgroundColor: colors.white,
                    borderTopWidth: 0,
                    elevation: 16,
                    shadowColor: colors.primary,
                    shadowOffset: { width: 0, height: -4 },
                    shadowOpacity: 0.1,
                    shadowRadius: 12,
                    height: 60 + insets.bottom,
                    paddingTop: 8,
                    paddingBottom: Math.max(insets.bottom, 8),
                },
                tabBarLabelStyle: {
                    fontSize: 11,
                    fontWeight: '600',
                    marginTop: 4,
                },
                tabBarItemStyle: {
                    paddingTop: 4,
                },
                headerShown: false,
            }}
        >
            <Tabs.Screen
                name="index"
                options={{
                    title: 'Orders',
                    tabBarIcon: ({ color, focused }) => (
                        <View className={`items-center justify-center ${focused ? 'w-12 h-8 rounded-2xl bg-accent/10' : 'w-12 h-8'}`}>
                            <Ionicons
                                name={focused ? 'list' : 'list-outline'}
                                size={24}
                                color={focused ? colors.accent : colors.secondary}
                            />
                        </View>
                    ),
                }}
            />
            <Tabs.Screen
                name="wallet"
                options={{
                    title: 'Wallet',
                    tabBarIcon: ({ color, focused }) => (
                        <View className={`items-center justify-center ${focused ? 'w-12 h-8 rounded-2xl bg-accent/10' : 'w-12 h-8'}`}>
                            <Ionicons
                                name={focused ? 'wallet' : 'wallet-outline'}
                                size={24}
                                color={focused ? colors.accent : colors.secondary}
                            />
                        </View>
                    ),
                }}
            />
            <Tabs.Screen
                name="navigate"
                options={{
                    title: 'Navigate',
                    tabBarIcon: ({ color, focused }) => (
                        <View className={`items-center justify-center ${focused ? 'w-12 h-8 rounded-2xl bg-accent/10' : 'w-12 h-8'}`}>
                            <Ionicons
                                name={focused ? 'navigate' : 'navigate-outline'}
                                size={24}
                                color={focused ? colors.accent : colors.secondary}
                            />
                        </View>
                    ),
                }}
            />
            <Tabs.Screen
                name="messages"
                options={{
                    title: 'Messages',
                    tabBarIcon: ({ color, focused }) => (
                        <View className={`items-center justify-center ${focused ? 'w-12 h-8 rounded-2xl bg-accent/10' : 'w-12 h-8'}`}>
                            <Ionicons
                                name={focused ? 'chatbubbles' : 'chatbubbles-outline'}
                                size={24}
                                color={focused ? colors.accent : colors.secondary}
                            />
                            {totalUnread > 0 && (
                                <View className="absolute -top-0.5 -right-0.5 bg-accent min-w-5 h-5 rounded-full items-center justify-center px-1">
                                    <Text className="text-white text-xs font-bold">
                                        {totalUnread > 99 ? '99+' : totalUnread}
                                    </Text>
                                </View>
                            )}
                        </View>
                    ),
                    tabBarBadge: totalUnread > 0 ? totalUnread : undefined,
                    tabBarBadgeStyle: {
                        backgroundColor: colors.accent,
                        color: colors.white,
                        fontSize: 10,
                        fontWeight: '700',
                        minWidth: 18,
                        height: 18,
                    },
                }}
            />
            <Tabs.Screen
                name="account"
                options={{
                    title: 'Account',
                    tabBarIcon: ({ color, focused }) => (
                        <View className={`items-center justify-center ${focused ? 'w-12 h-8 rounded-2xl bg-accent/10' : 'w-12 h-8'}`}>
                            <Ionicons
                                name={focused ? 'person-circle' : 'person-circle-outline'}
                                size={24}
                                color={focused ? colors.accent : colors.secondary}
                            />
                        </View>
                    ),
                }}
            />
        </Tabs>
    );
}
