import React from 'react';
import { ReasonPickerModal, type ReasonOption } from '@/components/ui';
import type { DriverCancellationReason } from '@/features/driver/services/driverOrders';

interface DriverCancelTripModalProps {
  visible: boolean;
  customerName: string;
  isSubmitting: boolean;
  errorMessage: string | null;
  onConfirm: (reason: DriverCancellationReason) => void;
  onClose: () => void;
}

// Each id is stored with the cancellation (driver_cancellation_reasons() on the server).
const driverCancellationOptions: ReasonOption<DriverCancellationReason>[] = [
  { id: 'customer_no_show', label: "Customer didn't show up", icon: 'person-remove-outline' },
  { id: 'customer_unreachable', label: "Can't reach the customer", icon: 'call-outline' },
  { id: 'customer_asked_to_cancel', label: 'Customer asked me to cancel', icon: 'chatbubble-ellipses-outline' },
  { id: 'pickup_unreachable', label: "Can't get to the pickup", icon: 'navigate-outline' },
  { id: 'vehicle_problem', label: 'Problem with my vehicle', icon: 'construct-outline' },
  { id: 'safety_concern', label: 'Safety concern', icon: 'shield-outline' },
  { id: 'emergency', label: 'Personal emergency', icon: 'medkit-outline' },
  { id: 'other', label: 'Other reason', icon: 'ellipsis-horizontal-outline' },
];

/** Asks the driver for a required reason before cancelling an accepted ride. */
export function DriverCancelTripModal({
  visible,
  customerName,
  isSubmitting,
  errorMessage,
  onConfirm,
  onClose,
}: DriverCancelTripModalProps) {
  return (
    <ReasonPickerModal
      visible={visible}
      title="Cancel this ride?"
      subtitle={`2Go will find ${customerName} another driver.`}
      warning="Frequent cancellations are recorded and may affect your account."
      question="Why are you cancelling?"
      options={driverCancellationOptions}
      confirmLabel="Cancel Ride"
      keepLabel="Keep Ride"
      isSubmitting={isSubmitting}
      errorMessage={errorMessage}
      onConfirm={(reason) => onConfirm(reason)}
      onClose={onClose}
    />
  );
}
