import { fontFamilies } from '../theme';
import React, { useState, useEffect, useRef } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  Modal,
  ActivityIndicator,
  BackHandler,
  ScrollView,
  TouchableOpacity,
  Keyboard,
  ToastAndroid,
  Platform,
} from 'react-native';
import ChatScreen from './ChatScreen';
import HomeScreen from './HomeScreen';
import ProfileSelectorScreen from './ProfileSelectorScreen';
import ParentalGate from '../components/ParentalGate';
import ParentsHub from '../components/ParentsHub';
import * as SecureStore from 'expo-secure-store';
import { getStudents, createStudent, clearToken, getSavedUserId, getVoiceEligibility } from '../services/api';
import { configureBilling, isPremiumActive } from '../services/billing';
import { TabBar, TabKey } from '../ui/TabBar';
import { LinearGradient } from '../ui/LinearGradient';
import { Screen, Mascot, Button, Card, Pill, FadeSlideIn, Bounce, PressScale, KeyboardAwareView, AppIcon } from '../ui';
import { AskieCompanion } from '../ui/AskieCompanion';
import { getAvatarOption } from '../utils/avatars';
import { colors, radii, typography, spacing, gradients, shadows } from '../theme';

export type Student = { id: string; student_name: string; avatar?: string | null };

type Props = {
  initialStudent?: Student | null;
  onLogout: () => void;
  onOpenPaywall: () => void;
  onOpenTranscript: (student: Student, thread?: { id: string; title: string }) => void;
  onStartCall: (student: Student, initialMode?: 'voice' | 'video') => void;
  onLimitReached: (reason?: string) => void;
  billingVersion?: number;
  forcedTab?: TabKey;
  onTabChange?: (tab: TabKey) => void;
  homeTransitionKey?: number;
  parentsInitiallyUnlocked?: boolean;
};

export default function MainShellScreen({
  initialStudent = null,
  onLogout,
  onOpenPaywall,
  onOpenTranscript,
  onStartCall,
  onLimitReached,
  billingVersion = 0,
  forcedTab,
  onTabChange,
  homeTransitionKey = 0,
  parentsInitiallyUnlocked = false,
}: Props) {
  const insets = useSafeAreaInsets();
  const [localTab, setLocalTab] = useState<TabKey>(forcedTab || 'home');
  const [prevForcedTab, setPrevForcedTab] = useState(forcedTab);

  if (forcedTab && forcedTab !== prevForcedTab) {
    setPrevForcedTab(forcedTab);
    setLocalTab(forcedTab);
  }

  const tab = forcedTab ?? localTab;

  const changeTab = (nextTab: TabKey) => {
    if (tab === 'parents' && nextTab !== 'parents') {
      setParentsUnlocked(false);
      if (!activeStudent && students.length > 0) {
        setShowProfilePicker(true);
      }
    }
    if (nextTab === 'call') {
      isPremiumActive().then(setIsPremium).catch(() => {});
      SecureStore.getItemAsync('kidsko_parent_curfew')
        .then((val) => setCurfewEnabled(val === 'true'))
        .catch(() => {});
      getVoiceEligibility()
        .then((v) => setWeeklyVoiceMinutes(v.minutesRemaining))
        .catch(() => {});
    }
    setLocalTab(nextTab);
    setPrevForcedTab(nextTab);
    onTabChange?.(nextTab);
  };
  const [isPremium, setIsPremium] = useState(false);
  const [weeklyVoiceMinutes, setWeeklyVoiceMinutes] = useState<number | null>(null);
  const [students, setStudents] = useState<Student[]>(initialStudent ? [initialStudent] : []);
  const [activeStudent, setActiveStudent] = useState<Student | null>(initialStudent);
  const [loadingStudents, setLoadingStudents] = useState(!initialStudent);
  const [studentsLoadError, setStudentsLoadError] = useState<string | null>(null);
  const [queuedTopic, setQueuedTopic] = useState<{ id: number; prompt: string } | null>(null);
  const [homeStatsRefreshKey, setHomeStatsRefreshKey] = useState(0);

  // Sync student passed in immediately after onboarding / call / transcript
  useEffect(() => {
    if (!initialStudent) return;
    setActiveStudent(initialStudent);
    setShowProfilePicker(false);
    setStudents((prev) => {
      const idx = prev.findIndex((s) => s.id === initialStudent.id);
      if (idx === -1) return [initialStudent, ...prev];
      const next = [...prev];
      next[idx] = { ...prev[idx], ...initialStudent };
      return next;
    });
    setLoadingStudents(false);
  }, [initialStudent?.id, initialStudent?.student_name, initialStudent?.avatar]);

  useEffect(() => {
    if (tab === 'home') {
      setHomeStatsRefreshKey((k) => k + 1);
    }
  }, [tab, homeTransitionKey]);

  // Child switcher & First-run state
  const [showProfilePicker, setShowProfilePicker] = useState<boolean>(
    !initialStudent && !parentsInitiallyUnlocked
  );
  const [pickerGateVisible, setPickerGateVisible] = useState(false);
  const [showSwitcherModal, setShowSwitcherModal] = useState(false);
  const [firstRunName, setFirstRunName] = useState('');
  const [addingFirstRun, setAddingFirstRun] = useState(false);
  const [firstRunError, setFirstRunError] = useState<string | null>(null);

  // Parents tab gate state
  const [parentsUnlocked, setParentsUnlocked] = useState(parentsInitiallyUnlocked);
  const [logoutGateVisible, setLogoutGateVisible] = useState(false);
  const [curfewEnabled, setCurfewEnabled] = useState(false);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const lastBackPressRef = useRef<number>(0);

  useEffect(() => {
    if (parentsInitiallyUnlocked) {
      setParentsUnlocked(true);
    }
  }, [parentsInitiallyUnlocked]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const loadStudentList = async (): Promise<Student[]> => {
    setStudentsLoadError(null);
    try {
      const list = await getStudents();
      setStudents([...list]);
      if (list.length > 0) {
        setActiveStudent((prev) => {
          if (!prev) return null; // Let ProfileSelectorScreen prompt user to pick a profile
          return list.find((s) => s.id === prev.id) || list[0];
        });
      } else {
        setActiveStudent(null);
        setShowProfilePicker(false);
      }
      return list;
    } catch (err: any) {
      console.warn('Failed to load students in shell:', err.message);
      setStudentsLoadError(
        err?.message || 'Could not reach the server. Please check your connection and try again.'
      );
      return [];
    } finally {
      setLoadingStudents(false);
    }
  };

  useEffect(() => {
    (async () => {
      const savedUserId = await getSavedUserId();
      if (savedUserId) {
        configureBilling(savedUserId);
      }
      try {
        const prem = await isPremiumActive();
        setIsPremium(prem);
      } catch {}
    })();
    loadStudentList();
  }, []);

  // Re-check the plan after a purchase (the shell stays mounted behind the paywall)
  useEffect(() => {
    if (billingVersion === 0) return;
    isPremiumActive().then(setIsPremium).catch(() => {});
  }, [billingVersion]);

  // Handle hardware back on Android:
  // - Inside unlocked Parent Dashboard: block hardware back (must close via top-right ✕ cross button)
  // - On Chat / Call / locked Parents: return to Home tab
  // - On Home tab: double press within 2s to exit app
  useEffect(() => {
    const onBackPress = () => {
      if (pickerGateVisible) {
        return false; // Modal handles back press via onRequestClose
      }
      if (showProfilePicker) {
        if (activeStudent) {
          setShowProfilePicker(false);
          return true;
        }
        const now = Date.now();
        if (now - lastBackPressRef.current < 2000) {
          BackHandler.exitApp();
          return true;
        }
        lastBackPressRef.current = now;
        if (Platform.OS === 'android') {
          ToastAndroid.show('Press back again to exit', ToastAndroid.SHORT);
        }
        return true;
      }
      if (showSwitcherModal) {
        setShowSwitcherModal(false);
        return true;
      }
      if (tab === 'parents') {
        if (parentsUnlocked) {
          return true;
        }
        changeTab('home');
        return true;
      }
      if (tab !== 'home') {
        changeTab('home');
        return true;
      }
      const now = Date.now();
      if (now - lastBackPressRef.current < 2000) {
        BackHandler.exitApp();
        return true;
      }
      lastBackPressRef.current = now;
      if (Platform.OS === 'android') {
        ToastAndroid.show('Press back again to exit', ToastAndroid.SHORT);
      }
      return true;
    };
    const backHandler = BackHandler.addEventListener('hardwareBackPress', onBackPress);
    return () => backHandler.remove();
  }, [tab, parentsUnlocked, showSwitcherModal, showProfilePicker, pickerGateVisible, activeStudent]);

  // Tab change handler: re-lock parents tab whenever leaving it, refresh billing on call tab
  const handleTabSelect = (nextTab: TabKey) => {
    changeTab(nextTab);
  };

  const isCurfewActive = () => {
    if (!curfewEnabled) return false;
    const hour = new Date().getHours();
    return hour >= 20 || hour < 7;
  };

  // First-run ungated child creation
  const handleAddFirstChild = async () => {
    const trimmed = firstRunName.trim();
    if (!trimmed) {
      setFirstRunError('Please enter a name.');
      return;
    }
    setAddingFirstRun(true);
    setFirstRunError(null);
    try {
      const res = await createStudent(trimmed);
      setFirstRunName('');
      const updatedList = await getStudents();
      setStudents(updatedList);
      if (res && res.id) {
        setActiveStudent(res);
      } else if (updatedList.length > 0) {
        setActiveStudent(updatedList[0]);
      }
    } catch (err: any) {
      setFirstRunError(err.message || 'Failed to add child.');
    } finally {
      setAddingFirstRun(false);
    }
  };

  if (loadingStudents) {
    return (
      <Screen>
        <View style={styles.centerContainer}>
          <Mascot size="m" />
          <ActivityIndicator size="small" color={colors.coralStrong} style={{ marginTop: 16 }} />
          <Text style={[styles.firstRunSub, { marginTop: 12 }]}>Loading child profiles...</Text>
        </View>
      </Screen>
    );
  }

  if (studentsLoadError && students.length === 0) {
    return (
      <Screen>
        <View style={[styles.centerContainer, { paddingHorizontal: 24 }]}>
          <Mascot size="l" style={styles.firstRunMascot} />
          <Text style={styles.firstRunTitle}>Waking up Kidsko...</Text>
          <Text style={styles.firstRunSub}>
            {studentsLoadError}
          </Text>
          <Button
            title="Retry"
            onPress={() => {
              setLoadingStudents(true);
              loadStudentList();
            }}
            variant="primary"
            style={{ width: '100%', maxWidth: 260 }}
          />
          <TouchableOpacity
            style={{ marginTop: 16, padding: 8 }}
            onPress={async () => {
              await clearToken();
              onLogout();
            }}
          >
            <Text style={{ color: colors.subtext, fontFamily: fontFamilies.bold, fontSize: 13, textDecorationLine: 'underline' }}>
              Sign Out / Switch Account
            </Text>
          </TouchableOpacity>
        </View>
      </Screen>
    );
  }

  if (showProfilePicker && students.length > 0 && tab !== 'parents') {
    const openParentDashboardFromPicker = () => {
      setPickerGateVisible(true);
    };

    return (
      <View style={{ flex: 1 }}>
        <ProfileSelectorScreen
          students={students}
          activeStudentId={activeStudent?.id}
          onSelectStudent={(st) => {
            setActiveStudent(st);
            setShowProfilePicker(false);
            changeTab('home');
          }}
          onAddNewProfile={openParentDashboardFromPicker}
          onParentAccess={openParentDashboardFromPicker}
          onBackToActive={activeStudent ? () => setShowProfilePicker(false) : undefined}
        />
        <ParentalGate
          visible={pickerGateVisible}
          onSuccess={() => {
            setPickerGateVisible(false);
            setShowProfilePicker(false);
            setParentsUnlocked(true);
            changeTab('parents');
          }}
          onCancel={() => setPickerGateVisible(false)}
        />
      </View>
    );
  }

  return (
    <Screen safeBottom={false} edges={tab === 'call' ? ['left', 'right'] : ['top', 'left', 'right']}>
      {/* Main Tab Body */}
      <View style={styles.bodyContainer}>
        {/* TAB 0: HOME */}
        {tab === 'home' && (
          <FadeSlideIn key={`home_${homeTransitionKey}`} duration={220} style={{ flex: 1 }}>
            {activeStudent ? (
              <HomeScreen
                student={activeStudent}
                refreshKey={homeStatsRefreshKey}
                onStartVoice={() => {
                  onStartCall(activeStudent, 'voice');
                }}
                onStartCamera={() => {
                  onStartCall(activeStudent, 'video');
                }}
                onSelectTopic={(prompt) => {
                  setQueuedTopic({ id: Date.now() + Math.random(), prompt });
                  changeTab('chat');
                }}
                onOpenProfile={() => setShowProfilePicker(true)}
              />
            ) : (
              <KeyboardAwareView>
                <ScrollView contentContainerStyle={styles.firstRunContent} keyboardShouldPersistTaps="handled">
                  <Mascot size="l" style={styles.firstRunMascot} />
                  <Text style={styles.firstRunTitle}>Welcome to Kidsko!</Text>
                  <Text style={styles.firstRunSub}>
                    Add your child's name to get started with friendly homework help and chats.
                  </Text>
                  <Card style={styles.firstRunCard}>
                    <Text style={styles.firstRunLabel}>Child's Name</Text>
                    <TextInput
                      style={styles.firstRunInput}
                      placeholder="e.g. Aisha"
                      placeholderTextColor={colors.subtext}
                      value={firstRunName}
                      onChangeText={setFirstRunName}
                    />
                    {firstRunError && <Text style={styles.firstRunErrorText}>{firstRunError}</Text>}
                    <Button
                      title="Add Child & Start Learning"
                      onPress={handleAddFirstChild}
                      loading={addingFirstRun}
                      variant="primary"
                      style={{ marginTop: 8 }}
                    />
                  </Card>
                </ScrollView>
              </KeyboardAwareView>
            )}
          </FadeSlideIn>
        )}

        {/* TAB 1: CHAT (Kept mounted to preserve scroll, draft text, and attachments across tabs) */}
        <View style={[{ flex: 1 }, tab !== 'chat' && { display: 'none' }]}>
          {students.length === 0 ? (
            // Ungated first-run empty state
            <KeyboardAwareView>
            <ScrollView contentContainerStyle={styles.firstRunContent} keyboardShouldPersistTaps="handled">
              <Mascot size="l" style={styles.firstRunMascot} />
              <Text style={styles.firstRunTitle}>Welcome to Kidsko!</Text>
              <Text style={styles.firstRunSub}>
                Add your child's name to get started with friendly homework help and chats.
              </Text>

              <Card style={styles.firstRunCard}>
                <Text style={styles.firstRunLabel}>Child's Name</Text>
                <TextInput
                  style={styles.firstRunInput}
                  placeholder="e.g. Aisha"
                  placeholderTextColor={colors.subtext}
                  value={firstRunName}
                  onChangeText={setFirstRunName}
                />
                {firstRunError && (
                  <Text style={styles.firstRunErrorText}>{firstRunError}</Text>
                )}
                <Button
                  title="Add Child & Start Learning"
                  onPress={handleAddFirstChild}
                  loading={addingFirstRun}
                  variant="primary"
                  style={{ marginTop: 8 }}
                />
                <TouchableOpacity
                  style={{ marginTop: 14, alignItems: 'center', padding: 6 }}
                  onPress={async () => {
                    await clearToken();
                    onLogout();
                  }}
                >
                  <Text style={{ color: colors.subtext, fontFamily: fontFamilies.bold, fontSize: 13, textDecorationLine: 'underline' }}>
                    Sign Out / Switch Account
                  </Text>
                </TouchableOpacity>
              </Card>
            </ScrollView>
            </KeyboardAwareView>
          ) : activeStudent ? (
            <ChatScreen
              key={activeStudent.id}
              studentId={activeStudent.id}
              studentName={activeStudent.student_name}
              studentAvatar={activeStudent.avatar}
              queuedTopic={queuedTopic}
              onTopicConsumed={() => setQueuedTopic(null)}
              embedded={true}
              onBack={() => {
                changeTab('home');
              }}
              onLimitReached={onLimitReached}
              onSwitchStudent={() => setShowProfilePicker(true)}
            />
          ) : null}
        </View>

        {/* TAB 2: TALK LOBBY (Image 1) */}
        {tab === 'call' && (
          <FadeSlideIn key="call" duration={180} style={{ flex: 1 }}>
            <LinearGradient
              colors={['#5B7CFA', '#3FA7D6']}
              start={{ x: 0, y: 0 }}
              end={{ x: 0.8, y: 1 }}
              style={{ flex: 1 }}
            >
              {/* Top Security & Quota Pills Row */}
              <View style={[styles.lobbyPillRow, { paddingTop: insets.top + 12 }]}>
                <View style={styles.lobbyPill}>
                  <Text style={styles.lobbyPillText}>🔒 Safe call</Text>
                </View>
                <View style={styles.lobbyPill}>
                  <Text style={styles.lobbyPillText}>
                    {isPremium
                      ? '⏱️ Unlimited calls'
                      : `⏱️ ${weeklyVoiceMinutes !== null ? `${Math.ceil(weeklyVoiceMinutes)} min left this week` : '10 min left this week'}`}
                  </Text>
                </View>
              </View>

              {/* Centered Mascot Hero */}
              <View style={styles.lobbyCenter}>
                <View style={styles.lobbyMascotWrap}>
                  <AskieCompanion size="l" state="idle" interactive={true} standing={true} />
                </View>
                <Text style={styles.lobbyTitle}>Let's talk!</Text>
                <Text style={styles.lobbySub}>Tap the big button and ask me anything 🎉</Text>
              </View>

              {/* Bottom Big CTA Buttons (No suggestions as requested!) */}
              <View style={styles.lobbyBottomActions}>
                <Pressable
                  style={({ pressed }) => [
                    styles.lobbyStartVoiceBtn,
                    pressed && { transform: [{ scale: 0.97 }], borderBottomWidth: 2, marginTop: 4 },
                  ]}
                  onPress={() => {
                    console.log('[MainShell] Talk to me tapped!');
                    if (activeStudent) {
                      changeTab('home');
                      onStartCall(activeStudent, 'voice');
                    }
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Talk to me"
                >
                  <Text style={styles.lobbyBtnIcon}>🎤</Text>
                  <Text style={styles.lobbyBtnText}>Talk to me</Text>
                </Pressable>

                <Pressable
                  style={({ pressed }) => [
                    styles.lobbyStartCamBtn,
                    { marginTop: 14 },
                    pressed && { transform: [{ scale: 0.97 }], borderBottomWidth: 2, marginTop: 18 },
                  ]}
                  onPress={() => {
                    console.log('[MainShell] Show me tapped!');
                    if (activeStudent) {
                      changeTab('home');
                      onStartCall(activeStudent, 'video');
                    }
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Show me"
                >
                  <Text style={styles.lobbyBtnIcon}>📷</Text>
                  <Text style={styles.lobbyBtnText}>Show me</Text>
                </Pressable>
              </View>
            </LinearGradient>
          </FadeSlideIn>
        )}

        {/* TAB 3: PARENTS */}
        {tab === 'parents' && (
          <FadeSlideIn key="parents" duration={180} style={{ flex: 1 }}>
          <>
            {!parentsUnlocked ? (
              <View style={styles.gateWrapper}>
                <ParentalGate
                  visible={true}
                  onSuccess={() => setParentsUnlocked(true)}
                  onCancel={() => changeTab('home')}
                />
              </View>
            ) : (
              <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }} bounces={false}>
                <ParentsHub
                  students={students}
                  activeStudent={activeStudent}
                  onSelectStudent={(st) => setActiveStudent(st)}
                  onRefreshStudents={loadStudentList}
                  onOpenTranscript={onOpenTranscript}
                  onOpenPaywall={onOpenPaywall}
                  onRequestLogout={() => setLogoutGateVisible(true)}
                  onRequestClose={() => {
                    setParentsUnlocked(false);
                    changeTab('home');
                    if (!activeStudent && students.length > 0) {
                      setShowProfilePicker(true);
                    }
                  }}
                  onAccountDeleted={() => onLogout()}
                  billingVersion={billingVersion}
                />

                {/* Logout Parental Gate */}
                <ParentalGate
                  visible={logoutGateVisible}
                  onSuccess={async () => {
                    setLogoutGateVisible(false);
                    await clearToken();
                    onLogout();
                  }}
                  onCancel={() => setLogoutGateVisible(false)}
                />
              </ScrollView>
            )}
          </>
          </FadeSlideIn>
        )}
      </View>

      {/* Child Switcher Bottom Modal */}
      <Modal
        visible={showSwitcherModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowSwitcherModal(false)}
      >
        <Pressable
          style={styles.modalOverlay}
          onPress={() => setShowSwitcherModal(false)}
        >
          <Pressable style={styles.switcherSheet} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.switcherTitle}>Switch Student 🧒</Text>
            <View style={styles.switcherList}>
              {students.map((st) => {
                const isSelected = activeStudent?.id === st.id;
                return (
                  <Pressable
                    key={st.id}
                    style={[
                      styles.switcherItem,
                      isSelected && styles.switcherItemActive,
                    ]}
                    onPress={() => {
                      setActiveStudent(st);
                      setShowSwitcherModal(false);
                    }}
                  >
                    <Text style={styles.switcherItemIcon}>{getAvatarOption(st.avatar).emoji}</Text>
                    <Text
                      style={[
                        styles.switcherItemName,
                        isSelected && styles.switcherItemNameActive,
                      ]}
                    >
                      {st.student_name}
                    </Text>
                    {isSelected && <AppIcon name="check" size={16} color={colors.coralStrong} strokeWidth={2.8} />}
                  </Pressable>
                );
              })}
            </View>
            <Button
              title="Close"
              onPress={() => setShowSwitcherModal(false)}
              variant="ghost"
              style={{ marginTop: 12 }}
            />
          </Pressable>
        </Pressable>
      </Modal>

      {/* Bottom Tab Bar (hidden when inside Parental Dashboard or while typing with keyboard open) */}
      {tab !== 'parents' && !keyboardVisible && (
        <TabBar activeTab={tab} onSelectTab={handleTabSelect} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  centerContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  shellHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  brandText: {
    ...typography.subheading,
    fontFamily: fontFamilies.black,
    color: colors.coralStrong,
    letterSpacing: -0.5,
  },
  childChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.white,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radii.full,
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 6,
    maxWidth: 160,
  },
  childChipIcon: {
    fontSize: 14,
  },
  childChipName: {
    ...typography.label,
    fontSize: 13,
    color: colors.text,
    maxWidth: 90,
  },
  childChipArrow: {
    fontSize: 10,
    color: colors.subtext,
  },
  bodyContainer: {
    flex: 1,
  },
  firstRunContent: {
    padding: spacing.lg,
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
  },
  firstRunMascot: {
    marginBottom: spacing.md,
  },
  firstRunTitle: {
    ...typography.title,
    color: colors.text,
    textAlign: 'center',
    marginBottom: 6,
  },
  firstRunSub: {
    ...typography.body,
    color: colors.subtext,
    textAlign: 'center',
    maxWidth: 300,
    marginBottom: spacing.lg,
  },
  firstRunCard: {
    width: '100%',
    padding: spacing.lg,
    gap: spacing.sm,
  },
  firstRunLabel: {
    ...typography.label,
    color: colors.text,
  },
  firstRunInput: {
    backgroundColor: colors.white,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.text,
  },
  firstRunErrorText: {
    ...typography.caption,
    color: colors.coralStrong,
    fontFamily: fontFamilies.bold,
  },
  callBackdropOrb: {
    position: 'absolute',
    top: 50,
    alignSelf: 'center',
    width: 280,
    height: 280,
    borderRadius: 140,
    backgroundColor: 'rgba(255, 107, 107, 0.12)',
  },
  callTabContent: {
    flexGrow: 1,
    paddingHorizontal: 20,
    paddingTop: 36,
    paddingBottom: 48,
    alignItems: 'center',
  },
  callHeaderCenter: {
    alignItems: 'center',
    marginBottom: 28,
  },
  callMascotBadge: {
    width: 96,
    height: 96,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
    shadowColor: colors.coral,
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 8,
  },
  callMascotEmoji: {
    fontSize: 48,
  },
  callTitle: {
    ...typography.heading,
    fontSize: 28,
    fontFamily: fontFamilies.black,
    color: colors.white,
    textAlign: 'center',
    marginBottom: 8,
  },
  callSubtitle: {
    ...typography.body,
    fontSize: 14,
    fontFamily: fontFamilies.semiBold,
    color: 'rgba(255, 255, 255, 0.75)',
    textAlign: 'center',
    lineHeight: 20,
    maxWidth: 300,
  },
  callActionCardScale: {
    width: '100%',
    maxWidth: 340,
    marginBottom: 16,
  },
  callActionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: radii.xl,
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.15)',
    padding: 16,
  },
  callVisionCard: {
    backgroundColor: 'rgba(78, 205, 196, 0.08)',
    borderColor: 'rgba(78, 205, 196, 0.25)',
  },
  callVisionIconSquircle: {
    shadowColor: '#4ECDC4',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.4,
    shadowRadius: 10,
    elevation: 6,
  },
  newBadge: {
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  newBadgeText: {
    fontSize: 10,
    fontFamily: fontFamilies.black,
    color: colors.white,
  },
  callIconSquircle: {
    width: 52,
    height: 52,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  callIconEmoji: {
    fontSize: 24,
  },
  callActionInfo: {
    flex: 1,
    marginRight: 8,
  },
  callActionTitle: {
    ...typography.subheading,
    fontSize: 17,
    fontFamily: fontFamilies.extraBold,
    color: colors.white,
    marginBottom: 4,
  },
  callActionSub: {
    ...typography.caption,
    fontSize: 12,
    fontFamily: fontFamilies.semiBold,
    color: 'rgba(255, 255, 255, 0.7)',
    lineHeight: 16,
  },
  callArrowCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  callArrowText: {
    fontSize: 22,
    fontFamily: fontFamilies.bold,
    color: colors.white,
    marginTop: -2,
  },
  callPillContainer: {
    marginBottom: 16,
  },
  callPlanPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 6,
  },
  callPlanIcon: {
    fontSize: 14,
  },
  callPlanText: {
    fontSize: 12,
    fontFamily: fontFamilies.bold,
    color: 'rgba(255, 255, 255, 0.9)',
  },
  callTipCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
    maxWidth: 340,
  },
  callTipIcon: {
    fontSize: 18,
  },
  callTipText: {
    flex: 1,
    fontSize: 12,
    fontFamily: fontFamilies.semiBold,
    color: 'rgba(255, 255, 255, 0.75)',
    lineHeight: 17,
  },
  gateWrapper: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  parentsContent: {
    padding: spacing.lg,
    gap: spacing.md,
  },
  parentsTitle: {
    ...typography.heading,
    color: colors.text,
  },
  parentsSub: {
    ...typography.body,
    color: colors.subtext,
    marginBottom: spacing.sm,
  },
  parentsList: {
    gap: spacing.md,
  },
  actionCard: {
    padding: spacing.md,
  },
  actionCardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  actionCardIcon: {
    fontSize: 24,
  },
  actionCardTitle: {
    ...typography.label,
    color: colors.text,
  },
  actionCardSub: {
    ...typography.caption,
    color: colors.subtext,
    marginTop: 2,
  },
  actionCardArrow: {
    fontSize: 18,
    color: colors.subtext,
    fontFamily: fontFamilies.bold,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.lg,
  },
  switcherSheet: {
    width: '100%',
    backgroundColor: colors.white,
    borderRadius: radii.xl,
    padding: spacing.xl,
    gap: spacing.md,
  },
  switcherTitle: {
    ...typography.heading,
    color: colors.text,
    textAlign: 'center',
  },
  switcherList: {
    gap: spacing.sm,
  },
  switcherItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.background,
    gap: 12,
  },
  switcherItemActive: {
    borderColor: colors.coralStrong,
    backgroundColor: colors.cardBgMuted,
  },
  switcherItemIcon: {
    fontSize: 20,
  },
  switcherItemName: {
    ...typography.label,
    color: colors.text,
    flex: 1,
  },
  switcherItemNameActive: {
    color: colors.coralStrong,
    fontFamily: fontFamilies.extraBold,
  },
  checkmark: {
    fontSize: 16,
    color: colors.coralStrong,
    fontFamily: fontFamilies.extraBold,
  },
  lobbyPillRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 16,
  },
  lobbyPill: {
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.35)',
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  lobbyPillText: {
    fontSize: 12,
    fontFamily: fontFamilies.bold,
    color: colors.white,
  },
  lobbyCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  lobbyMascotWrap: {
    marginBottom: 20,
  },
  lobbyTitle: {
    fontSize: 32,
    fontFamily: fontFamilies.black,
    color: colors.white,
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  lobbySub: {
    fontSize: 15,
    fontFamily: fontFamilies.bold,
    color: 'rgba(255, 255, 255, 0.92)',
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 20,
  },
  lobbyBottomActions: {
    paddingHorizontal: 20,
    paddingBottom: 28,
  },
  lobbyStartVoiceBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FE5150',
    borderRadius: 24,
    height: 68,
    borderWidth: 2,
    borderBottomWidth: 6,
    borderColor: '#D94F4F',
    gap: 12,
    ...shadows.button,
  },
  lobbyStartCamBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#4ECDC4',
    borderRadius: 22,
    height: 60,
    borderWidth: 2,
    borderBottomWidth: 6,
    borderColor: '#2FA9A0',
    gap: 12,
    ...shadows.button,
  },
  lobbyBtnIcon: {
    fontSize: 26,
  },
  lobbyBtnText: {
    fontSize: 19,
    fontFamily: fontFamilies.black,
    color: colors.white,
  },
});
