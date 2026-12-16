import type { Ionicons } from '@expo/vector-icons';
import type { SupportCategory } from '@/services/support';
import { ACCOUNT_DELETION_GRACE_DAYS } from '@/constants/support';

export type HelpTopicId = 'ride' | 'delivery' | 'payment' | 'account';

export interface FaqItem {
  question: string;
  answer: string;
}

export interface HelpTopic {
  id: HelpTopicId;
  title: string;
  icon: keyof typeof Ionicons.glyphMap;
  category: SupportCategory;
  /** Issue types offered on the "Report a problem" form. */
  issueTypes: string[];
  faqs: FaqItem[];
}

export const HELP_TOPICS: Record<HelpTopicId, HelpTopic> = {
  ride: {
    id: 'ride',
    title: 'Ride Issues',
    icon: 'car-outline',
    category: 'ride',
    issueTypes: [
      'Driver didn’t arrive',
      'Driver was rude or unsafe',
      'Wrong route or long trip',
      'Vehicle didn’t match',
      'I lost an item',
      'Other ride problem',
    ],
    faqs: [
      {
        question: 'My driver isn’t moving or is taking too long',
        answer:
          'Open your trip to see the driver’s live location and arrival time. You can call or message the driver from the trip screen. If the driver hasn’t moved for a long time, you can cancel and request a new ride.',
      },
      {
        question: 'How do I cancel a ride?',
        answer:
          'On the trip screen tap Cancel and pick a reason. Cancelling before a driver accepts is free. A cancellation fee may apply after the driver has accepted or arrived.',
      },
      {
        question: 'The vehicle or driver doesn’t match the app',
        answer:
          'Do not get in. Check the plate number, driver photo and vehicle on the trip screen. If they don’t match, cancel the trip and report it here so we can investigate.',
      },
      {
        question: 'I left something in the vehicle',
        answer:
          'Go to Activity, open the trip and message the driver if the chat is still available. Otherwise report a lost item here with the trip details and we will contact the driver.',
      },
      {
        question: 'My driver took a longer route',
        answer:
          'Your fare is based on distance and time. If you believe the route was unreasonable, report it here and we will review the trip and adjust the fare if needed.',
      },
    ],
  },
  delivery: {
    id: 'delivery',
    title: 'Delivery Issues',
    icon: 'cube-outline',
    category: 'delivery',
    issueTypes: [
      'Package not delivered',
      'Package damaged',
      'Delivered to the wrong person',
      'Courier was rude or unsafe',
      'Other delivery problem',
    ],
    faqs: [
      {
        question: 'How do I track my delivery?',
        answer: 'Open the delivery from Activity to see the courier’s live location and estimated arrival.',
      },
      {
        question: 'What can’t I send?',
        answer:
          'Illegal, dangerous or prohibited items, including weapons, drugs, explosives, flammable materials, live animals and cash. Couriers may refuse a package that breaks these rules.',
      },
      {
        question: 'My package didn’t arrive or was damaged',
        answer: 'Report it here with the delivery selected. We will contact the courier and the recipient and follow up with you.',
      },
    ],
  },
  payment: {
    id: 'payment',
    title: 'Payment Issues',
    icon: 'card-outline',
    category: 'payment',
    issueTypes: [
      'I was charged the wrong amount',
      'Unexpected cancellation fee',
      'Fare was higher than the estimate',
      'Problem paying the driver',
      'Other payment problem',
    ],
    faqs: [
      {
        question: 'How is my fare calculated?',
        answer:
          'Fares include a base fare, plus distance and trip time, plus any waiting time at pickup. A minimum fare applies to short trips. You see an estimate before booking and a receipt after the trip.',
      },
      {
        question: 'Why is my fare different from the estimate?',
        answer:
          'The estimate assumes the planned route. Changes to the destination, extra stops, traffic, detours or waiting time can change the final fare.',
      },
      {
        question: 'When do cancellation fees apply?',
        answer:
          'Cancelling is free until a driver accepts. After the driver accepts or arrives, a cancellation fee may apply to compensate the driver’s time.',
      },
      {
        question: 'How do I ask for a refund or correction?',
        answer: 'Report the problem here within 7 days of the trip. We review every request and reply by email or in the app.',
      },
    ],
  },
  account: {
    id: 'account',
    title: 'Account Support',
    icon: 'person-outline',
    category: 'account',
    issueTypes: [
      'I can’t sign in',
      'Change my phone number or email',
      'Driver application question',
      'My account was suspended',
      'Other account problem',
    ],
    faqs: [
      {
        question: 'How do I edit my profile?',
        answer: 'Go to Account and tap your profile to change your name, photo and other details.',
      },
      {
        question: 'I forgot my password',
        answer: 'On the sign-in screen tap “Forgot password” and follow the code we send to your email.',
      },
      {
        question: 'How do I become a driver?',
        answer:
          'Go to Account and tap “Become a Driver”. Upload your licence, vehicle registration and insurance. We review applications and notify you once you are approved.',
      },
      {
        question: 'How do I delete my account?',
        answer: `Go to Account > Settings > Delete Account. Your account is permanently deleted after ${ACCOUNT_DELETION_GRACE_DAYS} days. If you sign in again before then, the deletion is cancelled.`,
      },
    ],
  },
};

export const SAFETY_TIPS = {
  customers: [
    'Check the plate number, vehicle and driver photo before you get in.',
    'Sit in the back seat and wear your seatbelt. On a motorbike, always wear a helmet.',
    'Share your trip details with a friend or family member.',
    'Keep calls and messages with your driver inside the 2Go app.',
    'Trust your instincts. If something feels wrong, end the trip in a safe, public place.',
  ],
  drivers: [
    'Never drive tired or under the influence of alcohol or drugs.',
    'Follow traffic laws and speed limits, and don’t use your phone while driving.',
    'Confirm the customer’s name before starting the trip.',
    'Keep a spare helmet for motorbike customers.',
    'Report any customer who threatens your safety, then drive to a safe place.',
  ],
};
