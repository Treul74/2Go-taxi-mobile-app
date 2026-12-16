import React, { useState } from 'react';
import { Pressable, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { openBrowserAsync, WebBrowserPresentationStyle } from 'expo-web-browser';
import { BackButton, Card } from '@/components/ui';
import { colors } from '@/constants/theme';
import type { FaqItem } from './content';

/** Opens a 2Go legal/support web page in the in-app browser. */
export function openWebPage(url: string) {
  return openBrowserAsync(url, { presentationStyle: WebBrowserPresentationStyle.AUTOMATIC });
}

/** Shared header + scroll container for every Help & Support screen. */
export function HelpScreenLayout({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <View className="flex-1 bg-background">
      <StatusBar barStyle="dark-content" />
      <SafeAreaView className="flex-1" edges={['top', 'bottom']}>
        <View className="flex-row items-center px-5 pt-4 pb-2">
          <BackButton style={{ marginRight: 12 }} />
          <View className="flex-1">
            <Text className="text-primary font-bold text-2xl">{title}</Text>
            {subtitle ? <Text className="text-secondary text-sm">{subtitle}</Text> : null}
          </View>
        </View>
        <ScrollView
          className="flex-1 px-5"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingTop: 8, paddingBottom: 48 }}
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

/** Small uppercase label above a section surface. */
export function SectionLabel({ children }: { children: string }) {
  return <Text className="text-secondary text-xs uppercase tracking-wide mt-6 mb-2 px-1">{children}</Text>;
}

/** One flat surface of expandable questions, separated by dividers. */
export function FaqList({ faqs }: { faqs: FaqItem[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Card variant="outlined" padding="none" radius="xl">
      {faqs.map((faq, index) => {
        const expanded = open === index;
        return (
          <Pressable
            key={faq.question}
            onPress={() => setOpen(expanded ? null : index)}
            className={`px-4 py-4 ${index > 0 ? 'border-t border-gray-100' : ''}`}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
          >
            <View className="flex-row items-center">
              <Text className="text-primary font-medium flex-1 pr-3">{faq.question}</Text>
              <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={18} color={colors.secondary} />
            </View>
            {expanded ? <Text className="text-secondary text-sm mt-2 leading-5">{faq.answer}</Text> : null}
          </Pressable>
        );
      })}
    </Card>
  );
}

/** Bulleted text rows inside one flat surface. */
export function BulletList({ items }: { items: string[] }) {
  return (
    <Card variant="outlined" padding="none" radius="xl">
      {items.map((item, index) => (
        <View key={item} className={`flex-row px-4 py-3 ${index > 0 ? 'border-t border-gray-100' : ''}`}>
          <Ionicons name="checkmark-circle-outline" size={18} color={colors.primary} style={{ marginTop: 1 }} />
          <Text className="text-primary text-sm ml-3 flex-1 leading-5">{item}</Text>
        </View>
      ))}
    </Card>
  );
}
