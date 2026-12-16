import { Card, Chip, SkeletonBox } from '@/components/ui';
import { colors } from '@/constants/theme';
import { SegmentedControl } from '../components';
import { useDeliveryStore, useRideStore } from '@/state';
import type { RideHistoryItem, RideHistoryStatus } from '@/features/customer/types';
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { RideListItem } from './components';

type TabKey = 'upcoming' | 'past';

const STATUS_LABEL: Record<string, string> = {
  pending: 'Finding a courier',
  accepted: 'Courier assigned',
  in_progress: 'On the way',
};

/** "2m ago" / "1h ago" / "3d ago" — for the active-delivery banner's "last checked" note, never implying this is live data. */
function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Activity screen showing ride + delivery history
 * Tabs: Upcoming / Past with status filters
 */
export function ActivityScreen() {
  const rideHistory = useRideStore((state) => state.rideHistory);
  const isLoadingHistory = useRideStore((state) => state.isLoadingHistory);
  const fetchRideHistory = useRideStore((state) => state.fetchRideHistory);
  const historyHasMore = useRideStore((state) => state.historyHasMore);
  const isLoadingMoreHistory = useRideStore((state) => state.isLoadingMoreHistory);
  const loadMoreRideHistory = useRideStore((state) => state.loadMoreRideHistory);

  // Delivery's own history + active-order pointer — a separate store slice
  // (deliveryStore owns the Delivery domain; see AGENTS.md's one-store-per-
  // domain rule), merged with Taxi's rideHistory only for display below.
  const deliveryHistory = useDeliveryStore((state) => state.deliveryHistory);
  const isLoadingDeliveryHistory = useDeliveryStore((state) => state.isLoadingDeliveryHistory);
  const fetchDeliveryHistory = useDeliveryStore((state) => state.fetchDeliveryHistory);
  const deliveryHistoryHasMore = useDeliveryStore((state) => state.deliveryHistoryHasMore);
  const isLoadingMoreDeliveryHistory = useDeliveryStore((state) => state.isLoadingMoreDeliveryHistory);
  const loadMoreDeliveryHistory = useDeliveryStore((state) => state.loadMoreDeliveryHistory);
  const activeDelivery = useDeliveryStore((state) => state.activeDelivery);

  const [activeTab, setActiveTab] = useState<TabKey>('upcoming');
  const [selectedFilter, setSelectedFilter] = useState<RideHistoryStatus | 'all'>('all');

  // Fetch the customer's real ride + delivery history from InsForge on
  // mount and every time this tab regains focus (each call is itself cache-
  // gated, so a focus re-fire within the TTL never reaches the network) --
  // never stale/mock data, never a continuous/background fetch. The
  // active-delivery banner below reads deliveryStore.activeDelivery
  // directly -- purely local, no fetch of its own.
  useFocusEffect(
    useCallback(() => {
      fetchRideHistory();
      fetchDeliveryHistory();
    }, [fetchRideHistory, fetchDeliveryHistory])
  );

  // Combined, date-sorted view of both services' history -- each item
  // already carries its own `mode`, so RideListItem (and this screen's own
  // status/tab filters) distinguish them without any extra bookkeeping here.
  const combinedHistory = useMemo<RideHistoryItem[]>(
    () => [...rideHistory, ...deliveryHistory].sort((a, b) => b.date.getTime() - a.date.getTime()),
    [rideHistory, deliveryHistory]
  );
  const isLoadingAnyHistory = isLoadingHistory || isLoadingDeliveryHistory;
  const anyHistoryHasMore = historyHasMore || deliveryHistoryHasMore;
  const isLoadingMoreAny = isLoadingMoreHistory || isLoadingMoreDeliveryHistory;

  const handleLoadMore = useCallback(() => {
    if (historyHasMore) loadMoreRideHistory();
    if (deliveryHistoryHasMore) loadMoreDeliveryHistory();
  }, [historyHasMore, deliveryHistoryHasMore, loadMoreRideHistory, loadMoreDeliveryHistory]);

  const handleTrackActiveDelivery = useCallback(() => {
    if (!activeDelivery) return;
    router.push({ pathname: '/(customer)/delivery/track', params: { orderId: activeDelivery.orderId } });
  }, [activeDelivery]);

  // Tab segments
  const tabs = [
    { key: 'upcoming', label: 'Upcoming' },
    { key: 'past', label: 'Past' },
  ];
  
  // Filter options  
  const filters: { key: RideHistoryStatus | 'all'; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'completed', label: 'Done' },
    { key: 'cancelled', label: 'Cancelled' },
    { key: 'scheduled', label: 'Scheduled' },
  ];
  
  // Filter rides based on tab and filter
  const filteredRides = useMemo(() => {
    let rides = combinedHistory;

    // Filter by tab
    if (activeTab === 'upcoming') {
      rides = rides.filter((r) => r.status === 'scheduled');
    } else {
      rides = rides.filter((r) => r.status !== 'scheduled');
    }

    // Filter by status (only for past tab)
    if (activeTab === 'past' && selectedFilter !== 'all') {
      rides = rides.filter((r) => r.status === selectedFilter);
    }

    return rides;
  }, [combinedHistory, activeTab, selectedFilter]);

  // Handle ride press — a delivery item opens Track Delivery (doubling as
  // "Order Details" for a finished order, see DeliveryTrackScreen's own doc
  // comment); a Taxi ride keeps its existing details route untouched.
  const handleRidePress = (id: string) => {
    const item = combinedHistory.find((r) => r.id === id);
    if (item?.mode === 'delivery') {
      router.push({ pathname: '/(customer)/delivery/track', params: { orderId: id } });
    } else {
      router.push(`/ride/${id}`);
    }
  };

  return (
    <View className="flex-1 bg-background">
      <StatusBar barStyle="dark-content" />

      <SafeAreaView className="flex-1" edges={['top']}>
        {/* Header */}
        <View className="px-5 pt-4 pb-2">
          <Text className="text-primary font-bold text-2xl">
            Activity
          </Text>
          <Text className="text-secondary text-sm mt-1">
            Your ride and delivery history
          </Text>
        </View>

        {/* Active delivery — a locally-persisted pointer only (see
            deliveryStore.ActiveDeliveryRef); never auto-fetched or
            auto-opened. Its own sibling surface, flat, no nested card. */}
        {activeDelivery && (
          <View className="mx-5 mb-1 bg-white border border-gray-200 rounded-3xl px-4 py-3 flex-row items-center">
            <View className="w-11 h-11 rounded-2xl bg-background items-center justify-center">
              <Ionicons name="cube-outline" size={20} color={colors.accent} />
            </View>
            <View className="flex-1 ml-3">
              <Text className="text-primary font-semibold text-sm">
                Active delivery · #2GO-{activeDelivery.orderNumber}
              </Text>
              <Text className="text-secondary text-xs mt-0.5">
                {STATUS_LABEL[activeDelivery.status] ?? activeDelivery.status} · last checked {relativeTime(activeDelivery.savedAt)}
              </Text>
            </View>
            <Pressable
              onPress={handleTrackActiveDelivery}
              className="bg-accent rounded-full px-4 py-2"
            >
              <Text className="text-white font-semibold text-xs">Track</Text>
            </Pressable>
          </View>
        )}

        {/* Tabs */}
        <View className="px-5 py-4">
          <SegmentedControl
            segments={tabs}
            selectedKey={activeTab}
            onChange={(key) => setActiveTab(key as TabKey)}
          />
        </View>

        {/* Filters (only for past tab) */}
        {activeTab === 'past' && (
          <View className="px-5 mb-3">
            <View className="flex-row justify-between gap-2">
              {filters.map((filter) => (
                <View key={filter.key} className="flex-1">
                  <Chip
                    label={filter.label}
                    selected={selectedFilter === filter.key}
                    onPress={() => setSelectedFilter(filter.key)}
                  />
                </View>
              ))}
            </View>
          </View>
        )}

        {/* Ride list */}
        <ScrollView
          className="flex-1 px-5"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: 120 }}
        >
          {isLoadingAnyHistory && combinedHistory.length === 0 ? (
            <>
              {[0, 1, 2].map((i) => (
                <View key={i} className="mb-3">
                  <SkeletonBox height={104} borderRadius={20} />
                </View>
              ))}
            </>
          ) : filteredRides.length === 0 ? (
            <View className="items-center py-16">
              <View className="w-20 h-20 rounded-full bg-gray-100 items-center justify-center mb-4">
                <Text className="text-4xl">
                  {combinedHistory.length === 0 ? '🚗' : activeTab === 'upcoming' ? '📅' : '🚗'}
                </Text>
              </View>
              <Text className="text-primary font-semibold text-lg">
                {combinedHistory.length === 0
                  ? 'No trips yet'
                  : activeTab === 'upcoming'
                    ? 'No scheduled rides'
                    : 'No history'
                }
              </Text>
              <Text className="text-secondary text-sm text-center mt-2 px-8">
                {combinedHistory.length === 0
                  ? 'Your ride and delivery history will appear here once you take your first trip'
                  : activeTab === 'upcoming'
                    ? 'Schedule a ride for later and it will appear here'
                    : 'Your completed and cancelled rides and deliveries will appear here'
                }
              </Text>
            </View>
          ) : (
            <Card padding="none" variant="outlined">
              {filteredRides.map((ride, index) => (
                <RideListItem
                  key={ride.id}
                  ride={ride}
                  onPress={handleRidePress}
                  isFirst={index === 0}
                />
              ))}
            </Card>
          )}
          {!isLoadingAnyHistory && anyHistoryHasMore && filteredRides.length > 0 && (
            <Pressable onPress={handleLoadMore} className="items-center py-4">
              <Text className="text-accent font-semibold">
                {isLoadingMoreAny ? 'Loading…' : 'Load more'}
              </Text>
            </Pressable>
          )}
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

