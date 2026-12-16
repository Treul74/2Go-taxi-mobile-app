import { colors } from '@/constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Modal, Pressable, Text, View } from 'react-native';
import { ANY_COURIER_EXPLANATION, COURIER_OPTIONS, type CourierKey } from './expressDelivery';

interface CourierSelectionModalProps {
  visible: boolean;
  onClose: () => void;
  courier: CourierKey;
  onSelect: (courier: CourierKey) => void;
}

/**
 * Courier/vehicle-category picker -- reused by both the Express order form
 * and the Enter Details screen so there is exactly one courier-selection
 * implementation (AGENTS.md: do not duplicate the payment/courier selector;
 * do not create a second courier-selection system). Options come from
 * expressDelivery.ts, never hardcoded here.
 */
export function CourierSelectionModal({ visible, onClose, courier, onSelect }: CourierSelectionModalProps) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/50">
        <SafeAreaView edges={['bottom']} className="bg-white rounded-t-5xl p-6">
          <Text className="text-primary font-bold text-xl mb-4">Choose a courier</Text>

          {COURIER_OPTIONS.map((opt) => {
            const selected = courier === opt.key;
            return (
              <Pressable
                key={opt.key}
                onPress={() => {
                  onSelect(opt.key);
                  onClose();
                }}
                className={`flex-row items-center p-4 rounded-3xl mb-2 ${selected ? 'bg-primary' : 'bg-gray-100'}`}
              >
                <Ionicons name={opt.icon} size={22} color={selected ? '#FFFFFF' : colors.primary} />
                <View className="flex-1 ml-4">
                  <Text className={`font-medium text-base ${selected ? 'text-white' : 'text-primary'}`}>
                    {opt.label}
                  </Text>
                  {opt.key === 'any' && (
                    <Text className={`text-xs mt-0.5 ${selected ? 'text-white/80' : 'text-secondary'}`}>
                      {ANY_COURIER_EXPLANATION}
                    </Text>
                  )}
                </View>
                {selected && <Ionicons name="checkmark-circle" size={22} color="#FFFFFF" />}
              </Pressable>
            );
          })}

          <Pressable onPress={onClose} className="mt-2 items-center py-3">
            <Text className="text-primary font-semibold text-base">Cancel</Text>
          </Pressable>
        </SafeAreaView>
      </View>
    </Modal>
  );
}
