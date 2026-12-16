import React from 'react';
import { Image, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { MenuList } from '@/features/shared/account/components';
import { COMPANY, COMPANY_WEBSITE, LEGAL_URLS, SUPPORT_CONTACT } from '@/constants/support';
import { HelpScreenLayout, SectionLabel, openWebPage } from './components';

const appIcon = require('@/assets/images/icon.png');

export function getAppVersion(): string {
  return Constants.expoConfig?.version ?? '1.0.0';
}

/** About 2Go: version, company, and legal documents. */
export function AboutScreen() {
  return (
    <HelpScreenLayout title={`About ${COMPANY.appName}`}>
      <View className="items-center mt-4">
        <Image source={appIcon} className="w-20 h-20 rounded-3xl" accessibilityIgnoresInvertColors />
        <Text className="text-primary font-bold text-xl mt-3">{COMPANY.appName}</Text>
        <Text className="text-secondary text-sm">Version {getAppVersion()}</Text>
        <Text className="text-primary text-sm text-center mt-3 px-4 leading-5">
          Rides and deliveries by motorbike, car, tricycle and truck, built for towns across {COMPANY.country}.
        </Text>
      </View>

      <SectionLabel>Legal</SectionLabel>
      <MenuList
        items={[
          {
            id: 'terms',
            icon: 'document-text-outline',
            label: 'Terms of Service',
            onPress: () => openWebPage(LEGAL_URLS.terms),
          },
          {
            id: 'privacy',
            icon: 'lock-closed-outline',
            label: 'Privacy Policy',
            onPress: () => openWebPage(LEGAL_URLS.privacy),
          },
          {
            id: 'guidelines',
            icon: 'people-outline',
            label: 'Community Guidelines',
            onPress: () => openWebPage(LEGAL_URLS.guidelines),
          },
        ]}
      />

      <SectionLabel>Company</SectionLabel>
      <MenuList
        items={[
          {
            id: 'company',
            icon: 'business-outline',
            label: `About ${COMPANY.legalName}`,
            subtitle: `CEO: ${COMPANY.ceo} · ${SUPPORT_CONTACT.address}`,
            onPress: () => openWebPage(COMPANY_WEBSITE.about),
          },
          {
            id: 'website',
            icon: 'globe-outline',
            label: 'Website',
            subtitle: COMPANY_WEBSITE.home.replace(/^https:\/\//, '').replace(/\/$/, ''),
            onPress: () => openWebPage(COMPANY_WEBSITE.home),
          },
          {
            id: 'contact',
            icon: 'mail-outline',
            label: `Contact ${COMPANY.legalName}`,
            subtitle: 'Business and partnership enquiries',
            onPress: () => openWebPage(COMPANY_WEBSITE.contact),
          },
        ]}
      />

      <Text className="text-secondary text-xs text-center mt-6">
        © {new Date().getFullYear()} {COMPANY.legalName}. All rights reserved.
      </Text>
    </HelpScreenLayout>
  );
}
