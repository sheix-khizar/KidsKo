import React from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  ScrollView,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from '../ui/LinearGradient';
import { AskieCompanion } from '../ui/AskieCompanion';
import { FadeSlideIn, PressScale } from '../ui/motion';
import { AppIcon } from '../ui/AppIcon';
import { getAvatarOption } from '../utils/avatars';
import { fontFamilies, shadows } from '../theme';

export type ProfileStudent = {
  id: string;
  student_name: string;
  avatar?: string | null;
};

type Props = {
  students: ProfileStudent[];
  activeStudentId?: string | null;
  onSelectStudent: (student: ProfileStudent) => void;
  onAddNewProfile: () => void;
  onParentAccess: () => void;
  onBackToActive?: () => void;
};

export default function ProfileSelectorScreen({
  students,
  activeStudentId,
  onSelectStudent,
  onAddNewProfile,
  onParentAccess,
  onBackToActive,
}: Props) {
  const insets = useSafeAreaInsets();

  return (
    <LinearGradient
      colors={['#FF7B54', '#FE586A', '#F43F7A']}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.9, y: 1 }}
      style={styles.container}
    >
      {/* Decorative soft background circles */}
      <View style={styles.bgCircleTop} pointerEvents="none" />
      <View style={styles.bgCircleBottom} pointerEvents="none" />

      {/* Top Row: Parent Access pill & optional close button when switching */}
      <View style={[styles.topBar, { paddingTop: insets.top + 14 }]}>
        <PressScale onPress={onParentAccess}>
          <View style={styles.parentPill}>
            <Text style={styles.parentPillEmoji}>🔒</Text>
            <Text style={styles.parentPillText}>Parent Access</Text>
          </View>
        </PressScale>

        {onBackToActive ? (
          <Pressable
            style={styles.closeBtn}
            onPress={onBackToActive}
            accessibilityLabel="Close profile selector"
            accessibilityRole="button"
          >
            <AppIcon name="close" size={18} color="#FFFFFF" strokeWidth={2.6} />
          </Pressable>
        ) : (
          <View style={{ width: 38 }} />
        )}
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom + 32, 40) },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <FadeSlideIn delay={0} style={styles.heroBox}>
          <View style={styles.mascotWrap}>
            <AskieCompanion size="m" state="idle" interactive={false} standing={true} />
          </View>
          <Text style={styles.title}>Who's playing{'\n'}today?</Text>
          <Text style={styles.subtitle}>Select a profile to begin the fun!</Text>
        </FadeSlideIn>

        <FadeSlideIn delay={80} style={styles.grid}>
          {students.map((st) => {
            const avatarOpt = getAvatarOption(st.avatar);
            const isSelected = activeStudentId === st.id;
            return (
              <PressScale
                key={st.id}
                style={styles.cardWrap}
                onPress={() => onSelectStudent(st)}
              >
                <View style={[styles.profileCard, isSelected && styles.profileCardSelected]}>
                  <LinearGradient
                    colors={avatarOpt.colors}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.avatarCircle}
                  >
                    <Text style={styles.avatarEmoji}>{avatarOpt.emoji}</Text>
                  </LinearGradient>
                  <Text style={styles.profileName} numberOfLines={1}>
                    {st.student_name}
                  </Text>
                  <Text style={styles.profileMeta}>
                    {isSelected ? 'Active' : 'Tap to learn'}
                  </Text>
                </View>
              </PressScale>
            );
          })}

          {/* Add New Profile Card -> navigates to Parent Dashboard via Parental Gate */}
          <PressScale style={styles.cardWrap} onPress={onAddNewProfile}>
            <View style={styles.addCard}>
              <View style={styles.addCircle}>
                <View style={styles.plusIcon}>
                  <View style={styles.plusBarH} />
                  <View style={styles.plusBarV} />
                </View>
              </View>
              <Text style={styles.addText}>Add New{'\n'}Profile</Text>
            </View>
          </PressScale>
        </FadeSlideIn>
      </ScrollView>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  bgCircleTop: {
    position: 'absolute',
    top: -90,
    right: -80,
    width: 240,
    height: 240,
    borderRadius: 120,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  bgCircleBottom: {
    position: 'absolute',
    bottom: -100,
    left: -70,
    width: 260,
    height: 260,
    borderRadius: 130,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingBottom: 8,
  },
  parentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.35)',
  },
  parentPillEmoji: {
    fontSize: 13,
  },
  parentPillText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontFamily: fontFamilies.bold,
  },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.35)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  heroBox: {
    alignItems: 'center',
    marginBottom: 28,
  },
  mascotWrap: {
    marginBottom: 14,
  },
  title: {
    fontSize: 34,
    lineHeight: 40,
    fontFamily: fontFamilies.black,
    color: '#FFFFFF',
    textAlign: 'center',
    letterSpacing: -0.5,
  },
  subtitle: {
    marginTop: 10,
    fontSize: 15,
    fontFamily: fontFamilies.semiBold,
    color: 'rgba(255, 255, 255, 0.92)',
    textAlign: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 16,
  },
  cardWrap: {
    width: '45%',
    maxWidth: 175,
    minWidth: 140,
  },
  profileCard: {
    height: 200,
    borderRadius: 24,
    backgroundColor: 'rgba(255, 255, 255, 0.24)',
    borderWidth: 2,
    borderColor: 'rgba(255, 255, 255, 0.42)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 18,
    ...shadows.card,
  },
  profileCardSelected: {
    backgroundColor: 'rgba(255, 255, 255, 0.34)',
    borderColor: '#FFFFFF',
  },
  avatarCircle: {
    width: 88,
    height: 88,
    borderRadius: 44,
    borderWidth: 3,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  avatarEmoji: {
    fontSize: 44,
  },
  profileName: {
    fontSize: 19,
    fontFamily: fontFamilies.black,
    color: '#FFFFFF',
    textAlign: 'center',
  },
  profileMeta: {
    marginTop: 3,
    fontSize: 12,
    fontFamily: fontFamilies.semiBold,
    color: 'rgba(255, 255, 255, 0.88)',
    textAlign: 'center',
  },
  addCard: {
    height: 200,
    borderRadius: 24,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    borderWidth: 2,
    borderColor: 'rgba(255, 255, 255, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 18,
  },
  addCircle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    borderWidth: 2,
    borderColor: 'rgba(255, 255, 255, 0.85)',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  plusIcon: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  plusBarH: {
    position: 'absolute',
    width: 26,
    height: 3.5,
    borderRadius: 2,
    backgroundColor: '#FFFFFF',
  },
  plusBarV: {
    position: 'absolute',
    width: 3.5,
    height: 26,
    borderRadius: 2,
    backgroundColor: '#FFFFFF',
  },
  addText: {
    fontSize: 17,
    lineHeight: 22,
    fontFamily: fontFamilies.extraBold,
    color: '#FFFFFF',
    textAlign: 'center',
  },
});
