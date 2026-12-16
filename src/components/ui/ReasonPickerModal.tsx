import { colors } from '@/constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from './Button';

export interface ReasonOption<T extends string> {
  id: T;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
}

interface ReasonPickerModalProps<T extends string> {
  visible: boolean;
  title: string;
  subtitle?: string;
  /** Shown in a warning box above the reasons. */
  warning?: string;
  question: string;
  options: ReasonOption<T>[];
  confirmLabel: string;
  keepLabel: string;
  /** Lets the user add an optional note once a reason is picked. */
  allowNote?: boolean;
  /** True while the confirmation is being submitted: disables both buttons. */
  isSubmitting?: boolean;
  /** Shown above the buttons, e.g. a failed submission. */
  errorMessage?: string | null;
  onConfirm: (reason: T, note?: string) => void;
  onClose: () => void;
}

/**
 * Bottom-sheet modal that asks for a required reason (and an optional note)
 * before a destructive action, such as cancelling a ride.
 */
export function ReasonPickerModal<T extends string>(props: ReasonPickerModalProps<T>) {
  const { visible, isSubmitting = false, onClose } = props;
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={() => {
        if (!isSubmitting) onClose();
      }}
    >
      {/* Mounted only while visible, so every opening starts with no reason picked. */}
      {visible && <ReasonPickerSheet {...props} />}
    </Modal>
  );
}

function ReasonPickerSheet<T extends string>({
  title,
  subtitle,
  warning,
  question,
  options,
  confirmLabel,
  keepLabel,
  allowNote = false,
  isSubmitting = false,
  errorMessage,
  onConfirm,
  onClose,
}: ReasonPickerModalProps<T>) {
  const [selectedReason, setSelectedReason] = useState<T | null>(null);
  const [note, setNote] = useState('');

  const handleClose = () => {
    if (!isSubmitting) onClose();
  };

  const handleConfirm = () => {
    if (!selectedReason || isSubmitting) return;
    onConfirm(selectedReason, note.trim() || undefined);
  };

  return (
      <View className="flex-1 justify-end bg-black/50">
        <View className="bg-white rounded-t-5xl max-h-[90%]">
          {/* Header */}
          <View className="px-6 pt-6 pb-4 border-b border-gray-100">
            <View className="flex-row items-center justify-between mb-2">
              <Text className="text-primary font-bold text-xl">{title}</Text>
              <Pressable
                onPress={handleClose}
                className="w-8 h-8 rounded-full bg-gray-100 items-center justify-center"
              >
                <Ionicons name="close" size={20} color={colors.primary} />
              </Pressable>
            </View>
            {subtitle && <Text className="text-secondary text-sm">{subtitle}</Text>}
          </View>

          <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
            {warning && (
              <View className="px-6 py-4 mx-6 mt-4 bg-warning/10 rounded-3xl flex-row">
                <Ionicons name="warning-outline" size={20} color={colors.warning} />
                <Text className="text-warning text-sm ml-3 flex-1">{warning}</Text>
              </View>
            )}

            <View className="px-6 py-4">
              <Text className="text-primary font-semibold text-base mb-3">{question}</Text>

              {options.map((option) => {
                const selected = selectedReason === option.id;
                return (
                  <Pressable
                    key={option.id}
                    onPress={() => setSelectedReason(option.id)}
                    disabled={isSubmitting}
                    className={`flex-row items-center p-4 rounded-3xl mb-2 ${selected ? 'bg-primary' : 'bg-gray-100'}`}
                  >
                    <View
                      className={`w-10 h-10 rounded-full items-center justify-center ${selected ? 'bg-white/20' : 'bg-white'}`}
                    >
                      <Ionicons name={option.icon} size={20} color={selected ? colors.white : colors.primary} />
                    </View>
                    <Text className={`font-medium text-base ml-4 flex-1 ${selected ? 'text-white' : 'text-primary'}`}>
                      {option.label}
                    </Text>
                    {selected && <Ionicons name="checkmark-circle" size={24} color={colors.white} />}
                  </Pressable>
                );
              })}
            </View>

            {allowNote && selectedReason && (
              <View className="px-6 pb-4">
                <Text className="text-primary font-medium mb-2">Additional details (optional)</Text>
                <View className="bg-gray-100 rounded-3xl p-4">
                  <TextInput
                    className="text-primary text-base min-h-[80px]"
                    placeholder="Tell us more..."
                    placeholderTextColor={colors.secondary}
                    value={note}
                    onChangeText={setNote}
                    multiline
                    maxLength={200}
                    textAlignVertical="top"
                  />
                  <Text className="text-secondary text-xs text-right mt-1">{note.length}/200</Text>
                </View>
              </View>
            )}
          </ScrollView>

          {/* Actions */}
          <SafeAreaView edges={['bottom']} className="px-6 py-4 border-t border-gray-100">
            {errorMessage && (
              <View className="flex-row items-center bg-error/10 rounded-2xl px-4 py-3 mb-3">
                <Ionicons name="alert-circle-outline" size={18} color={colors.error} />
                <Text className="text-error text-sm ml-2 flex-1">{errorMessage}</Text>
              </View>
            )}
            <Button
              variant="accent"
              size="lg"
              fullWidth
              onPress={handleConfirm}
              disabled={!selectedReason || isSubmitting}
              loading={isSubmitting}
            >
              {confirmLabel}
            </Button>
            <Button variant="ghost" size="lg" fullWidth onPress={handleClose} disabled={isSubmitting} className="mt-2">
              {keepLabel}
            </Button>
          </SafeAreaView>
        </View>
      </View>
  );
}
