import React from 'react';
import { ReasonPickerModal, type ReasonOption } from '@/components/ui';
import type { CancellationReason } from '@/features/customer/types';

interface CancellationModalProps {
  visible: boolean;
  onClose: () => void;
  onConfirm: (reason: CancellationReason, note?: string) => void;
  driverName?: string;
}

// Each id is stored on the order (customer_cancellation_reasons() on the server).
const cancellationOptions: ReasonOption<CancellationReason>[] = [
  { id: 'changed_plans', label: 'Changed my plans', icon: 'calendar-outline' },
  { id: 'driver_too_far', label: 'Driver is too far away', icon: 'location-outline' },
  { id: 'long_wait', label: 'Wait time is too long', icon: 'time-outline' },
  { id: 'wrong_location', label: 'Wrong pickup location', icon: 'navigate-outline' },
  { id: 'found_alternative', label: 'Found another ride', icon: 'car-outline' },
  { id: 'price_too_high', label: 'Price is too high', icon: 'cash-outline' },
  { id: 'other', label: 'Other reason', icon: 'ellipsis-horizontal-outline' },
];

/**
 * Modal for cancelling an active ride with reason selection
 */
export function CancellationModal({ visible, onClose, onConfirm, driverName }: CancellationModalProps) {
  return (
    <ReasonPickerModal
      visible={visible}
      title="Cancel Ride?"
      subtitle={driverName ? `${driverName} is on the way to pick you up` : undefined}
      warning="Cancelling rides frequently may affect your account rating"
      question="Why are you cancelling?"
      options={cancellationOptions}
      confirmLabel="Confirm Cancellation"
      keepLabel="Keep Ride"
      allowNote
      onConfirm={(reason, note) => {
        onConfirm(reason, note);
        onClose();
      }}
      onClose={onClose}
    />
  );
}
