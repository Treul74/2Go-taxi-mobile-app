import { colors } from '@/constants/theme';
import '@/lib/polyfills';
import { usePollWhileActive } from '@/hooks/usePollWhileActive';
import { useMessagingStore } from '@/state';
import { Ionicons } from '@expo/vector-icons';
import { Tabs } from 'expo-router';
import React from 'react';
import { Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const UNREAD_BADGE_POLL_MS = 15000;

export default function DriverTabLayout() {
    const conversations = useMessagingStore((state) => state.conversations);
    const loadConversations = useMessagingStore((state) => state.loadConversations);
    const totalUnread = conversations.reduce((sum, c) => sum + c.unreadCount, 0);

    // Unread badge: polls only while the app is in the foreground.
    usePollWhileActive(loadConversations, UNREAD_BADGE_POLL_MS);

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
