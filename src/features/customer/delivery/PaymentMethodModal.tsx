import { colors } from '@/constants/theme';
import type { PaymentMethod } from '@/types';
import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Modal, Pressable, Text, View } from 'react-native';

interface PaymentMethodModalProps {
  visible: boolean;
  onClose: () => void;
  paymentMethod: PaymentMethod;
  onSelect: (method: PaymentMethod) => void;
}

const METHODS: { id: PaymentMethod; label: string; icon: keyof typeof Ionicons.glyphMap; available: boolean }[] = [
  { id: 'cash', label: 'Cash', icon: 'cash-outline', available: true },
  { id: 'mobile_money', label: 'Mobile Money', icon: 'phone-portrait-outline', available: false },
  { id: 'card', label: 'Card', icon: 'card-outline', available: false },
];

/**
 * Delivery's payment-method picker -- reused by both the Express order form
 * and the Enter Details screen so there is exactly one payment selector
 * implementation (AGENTS.md: do not duplicate the payment selector). Mirrors
 * deliveryStore.paymentMethod; cash is settleable today, mobile money/card
 * are not yet wired to a real payment processor.
 */
export function PaymentMethodModal({ visible, onClose, paymentMethod, onSelect }: PaymentMethodModalProps) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/50">
        <SafeAreaView edges={['bottom']} className="bg-white rounded-t-5xl p-6">
          <Text className="text-primary font-bold text-xl mb-4">Payment Method</Text>

          {METHODS.map((method) => (
            <Pressable
              key={method.id}
              disabled={!method.available}
              onPress={() => {
                onSelect(method.id);
                onClose();
              }}
              className={`flex-row items-center p-4 rounded-3xl mb-2 ${paymentMethod === method.id ? 'bg-primary' : 'bg-gray-100'
                } ${method.available ? '' : 'opacity-50'}`}
            >
              <Ionicons name={method.icon} size={24} color={paymentMethod === method.id ? '#FFFFFF' : colors.primary} />
              <Text className={`font-medium text-base ml-4 ${paymentMethod === method.id ? 'text-white' : 'text-primary'}`}>
                {method.label}
              </Text>
              {!method.available && <Text className="text-secondary text-sm ml-auto">Coming soon</Text>}
              {paymentMethod === method.id && (
                <Ionicons name="checkmark-circle" size={24} color="#FFFFFF" style={{ marginLeft: 'auto' }} />
              )}
            </Pressable>
          ))}

          <Pressable onPress={onClose} className="mt-2 items-center py-3">
            <Text className="text-primary font-semibold text-base">Cancel</Text>
          </Pressable>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

export function paymentMethodIcon(method: PaymentMethod): keyof typeof Ionicons.glyphMap {
  return method === 'cash' ? 'cash-outline' : method === 'card' ? 'card-outline' : 'phone-portrait-outline';
}
