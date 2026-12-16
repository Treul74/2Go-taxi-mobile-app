import React from 'react';
import { Alert, Linking, Text } from 'react-native';
import { MenuList } from '@/features/shared/account/components';
import { COMPANY, COMPANY_WEBSITE, LEGAL_URLS, SUPPORT_CONTACT } from '@/constants/support';
import { HelpScreenLayout, SectionLabel, openWebPage } from './components';

async function openLink(url: string) {
  try {
    await Linking.openURL(url);
  } catch {
    Alert.alert('Can’t open', 'No app on this phone can open this link.');
  }
}

/** Email / phone / WhatsApp contact for 2Go support. */
export function ContactSupportScreen() {
  return (
    <HelpScreenLayout title="Contact Support" subtitle={SUPPORT_CONTACT.hours}>
      <SectionLabel>Reach our team</SectionLabel>
      <MenuList
        items={[
          {
            id: 'email',
            icon: 'mail-outline',
            label: 'Email',
            subtitle: SUPPORT_CONTACT.email,
            onPress: () => openLink(`mailto:${SUPPORT_CONTACT.email}?subject=${encodeURIComponent(`${COMPANY.appName} support`)}`),
          },
          {
            id: 'call',
            icon: 'call-outline',
            label: 'Call',
            subtitle: SUPPORT_CONTACT.phoneDisplay,
            onPress: () => openLink(`tel:${SUPPORT_CONTACT.phone}`),
          },
          {
            id: 'whatsapp',
            icon: 'logo-whatsapp',
            label: 'WhatsApp',
            subtitle: SUPPORT_CONTACT.phoneDisplay,
            onPress: () => openLink(`https://wa.me/${SUPPORT_CONTACT.whatsapp}`),
          },
          {
            id: 'web',
            icon: 'globe-outline',
            label: 'Support website',
            subtitle: 'Help, policies and account deletion',
            onPress: () => openWebPage(LEGAL_URLS.support),
          },
          {
            id: 'company-contact',
            icon: 'business-outline',
            label: `Contact ${COMPANY.legalName}`,
            subtitle: 'Business and partnership enquiries',
            onPress: () => openWebPage(COMPANY_WEBSITE.contact),
          },
        ]}
      />
      <Text className="text-secondary text-xs mt-4 px-1">
        {COMPANY.appName} is operated by {COMPANY.legalName}, {SUPPORT_CONTACT.address}.
      </Text>
    </HelpScreenLayout>
  );
}
