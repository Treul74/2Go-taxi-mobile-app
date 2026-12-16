import { Button, Input } from '@/components/ui';
import { Ionicons } from '@expo/vector-icons';
import { Contact, ContactField, requestPermissionsAsync } from 'expo-contacts';
import React, { useEffect, useState } from 'react';
import {
    ActivityIndicator,
    FlatList,
    Modal,
    Pressable,
    Text,
    View
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

interface PhoneContact {
    id: string;
    name: string;
    phone: string;
}

const CONTACT_FIELDS = [ContactField.FULL_NAME, ContactField.PHONES] as const;

interface BookForSomeoneModalProps {
    visible: boolean;
    onClose: () => void;
    onConfirm: (contact: { name: string; phone: string }) => void;
    initialValue?: { name: string; phone: string } | null;
    /** Overrides the header title -- e.g. a delivery recipient picker reusing
     * this same contacts list/search/confirm UI under different wording. */
    title?: string;
}

export function BookForSomeoneModal({
    visible,
    onClose,
    onConfirm,
    initialValue,
    title = 'Book for someone else'
}: BookForSomeoneModalProps) {
    const [contacts, setContacts] = useState<PhoneContact[]>([]);
    const [filteredContacts, setFilteredContacts] = useState<PhoneContact[]>([]);
    const [searchQuery, setSearchQuery] = useState('');
    const [loading, setLoading] = useState(true);
    const [selectedContact, setSelectedContact] = useState<{ id?: string; name: string; phone: string } | null>(
        initialValue ? { name: initialValue.name, phone: initialValue.phone } : null
    );
    const [permissionStatus, setPermissionStatus] = useState<string | null>(null);

    useEffect(() => {
        if (visible) {
            loadContacts();
        }
    }, [visible]);

    async function loadContacts() {
        setLoading(true);
        try {
            const { status } = await requestPermissionsAsync();
            setPermissionStatus(status);

            if (status === 'granted') {
                const details = await Contact.getAllDetails(CONTACT_FIELDS);

                const phoneContacts: PhoneContact[] = [];
                for (const c of details) {
                    const name = c.fullName?.trim();
                    const phone = c.phones?.find(p => p.number)?.number;
                    if (name && phone) {
                        phoneContacts.push({ id: c.id, name, phone });
                    }
                }
                phoneContacts.sort((a, b) => a.name.localeCompare(b.name));

                setContacts(phoneContacts);
                setFilteredContacts(phoneContacts);
            }
        } catch (error) {
            console.error('Error loading contacts:', error);
        } finally {
            setLoading(false);
        }
    };

    const handleSearch = (text: string) => {
        setSearchQuery(text);
        if (text.trim() === '') {
            setFilteredContacts(contacts);
        } else {
            const query = text.toLowerCase();
            const filtered = contacts.filter(contact =>
                contact.name.toLowerCase().includes(query) ||
                contact.phone.includes(query)
            );
            setFilteredContacts(filtered);
        }
    };

    const handleSelectContact = (contact: PhoneContact) => {
        setSelectedContact(contact);
    };

    const handleConfirm = () => {
        if (selectedContact) {
            onConfirm({
                name: selectedContact.name,
                phone: selectedContact.phone
            });
            onClose();
        }
    };

    return (
        <Modal
            visible={visible}
            transparent
            animationType="slide"
            onRequestClose={onClose}
        >
            <View className="flex-1 justify-end bg-black/50">
                <View className="bg-white rounded-t-5xl h-[90%]">
                    {/* Header */}
                    <View className="px-6 pt-6 pb-4 border-b border-gray-100 flex-row items-center justify-between">
                        <Text className="text-primary font-bold text-xl">
                            {title}
                        </Text>
                        <Pressable
                            onPress={onClose}
                            className="w-8 h-8 rounded-full bg-gray-100 items-center justify-center"
                        >
                            <Ionicons name="close" size={20} color="#26344F" />
                        </Pressable>
                    </View>

                    {/* Search Bar */}
                    <View className="px-6 py-4">
                        <Input
                            placeholder="Search contacts..."
                            value={searchQuery}
                            onChangeText={handleSearch}
                            leftIcon="search-outline"
                            variant="filled"
                        />
                    </View>

                    {/* Contacts List */}
                    <View className="flex-1">
                        {loading ? (
                            <View className="flex-1 items-center justify-center">
                                <ActivityIndicator size="large" color="#FE5035" />
                                <Text className="text-secondary mt-4">Loading contacts...</Text>
                            </View>
                        ) : permissionStatus !== 'granted' ? (
                            <View className="flex-1 items-center justify-center px-10">
                                <Ionicons name="lock-closed-outline" size={64} color="#CBD5E1" />
                                <Text className="text-primary text-lg font-semibold mt-4 text-center">
                                    Contacts Permission Required
                                </Text>
                                <Text className="text-secondary text-center mt-2">
                                    Please enable contacts access in your device settings to select a recipient.
                                </Text>
                                <Button variant="accent" onPress={loadContacts} className="mt-6">
                                    Try Again
                                </Button>
                            </View>
                        ) : filteredContacts.length === 0 ? (
                            <View className="flex-1 items-center justify-center">
                                <Ionicons name="person-outline" size={64} color="#CBD5E1" />
                                <Text className="text-secondary mt-4">No contacts found</Text>
                            </View>
                        ) : (
                            <FlatList
                                data={filteredContacts}
                                keyExtractor={(item) => item.id}
                                renderItem={({ item: contact }) => {
                                    const isSelected = selectedContact?.id === contact.id;

                                    return (
                                        <Pressable
                                            onPress={() => handleSelectContact(contact)}
                                            className={`flex-row items-center px-6 py-4 border-b border-gray-50 ${isSelected ? 'bg-primary/5' : ''}`}
                                        >
                                            <View className={`w-12 h-12 rounded-full items-center justify-center ${isSelected ? 'bg-primary' : 'bg-gray-100'}`}>
                                                <Text className={`font-bold text-lg ${isSelected ? 'text-white' : 'text-primary'}`}>
                                                    {contact.name ? contact.name.charAt(0).toUpperCase() : '?'}
                                                </Text>
                                            </View>
                                            <View className="ml-4 flex-1">
                                                <Text className="text-primary font-semibold text-base">
                                                    {contact.name}
                                                </Text>
                                                <Text className="text-secondary text-sm">
                                                    {contact.phone}
                                                </Text>
                                            </View>
                                            {isSelected && (
                                                <Ionicons name="checkmark-circle" size={24} color="#FE5035" />
                                            )}
                                        </Pressable>
                                    );
                                }}
                            />
                        )}
                    </View>

                    {/* Footer with Next Button */}
                    <SafeAreaView edges={['bottom']} className="px-6 py-4 border-t border-gray-100">
                        <Button
                            variant="accent"
                            size="lg"
                            fullWidth
                            onPress={handleConfirm}
                            disabled={!selectedContact}
                            rightIcon="arrow-forward"
                        >
                            Next
                        </Button>
                    </SafeAreaView>
                </View>
            </View>
        </Modal>
    );
}
