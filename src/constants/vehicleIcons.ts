import type { VehicleType } from '@/types';
import type { Ionicons } from '@expo/vector-icons';

// Vehicle icon mapping. Lives here (not in VehicleCard) so rideStore can use it
// without a circular import through the component.
export const vehicleIcons: Record<VehicleType, keyof typeof Ionicons.glyphMap> = {
  economy: 'car-outline',
  comfort: 'car-sport-outline',
  bike: 'bicycle-outline',
  tricycle: 'navigate-outline',
  truck: 'bus-outline',
};
