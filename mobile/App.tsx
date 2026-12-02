import { useState, useEffect } from 'react';
import { View, Text, StyleSheet, BackHandler, LogBox, AppState } from 'react-native';

LogBox.ignoreAllLogs(true);
import * as SplashScreen from 'expo-splash-screen';
import { Mascot, LinearGradient, Bounce, FloatStar, LoadBar, SafeAreaProvider, FadeSlideIn } from './src/ui';
import WelcomeScreen from './src/screens/WelcomeScreen';
import RegisterScreen from './src/screens/RegisterScreen';
import VerifyOtpScreen from './src/screens/VerifyOtpScreen';
import LoginScreen from './src/screens/LoginScreen';
import OnboardingScreen from './src/screens/OnboardingScreen';
import MainShellScreen from './src/screens/MainShellScreen';
import PaywallScreen from './src/screens/PaywallScreen';
import TranscriptScreen from './src/screens/TranscriptScreen';
import LiveVoiceScreen from './src/screens/LiveVoiceScreen';
import { colors, fontFamilies, gradients } from './src/theme';
import {
  useFonts,
  Nunito_400Regular,
  Nunito_600SemiBold,
  Nunito_700Bold,
  Nunito_800ExtraBold,
  Nunito_900Black,
} from '@expo-google-fonts/nunito';
import {
  getToken,
  getStudents,
  setSessionExpiredHandler,
  isInactivityExpired,
  touchLastActive,
  clearToken,
} from './src/services/api';
import { loadSavedApiUrl } from './src/services/config';

// Keep native splash screen visible while JS bundle boots
SplashScreen.preventAutoHideAsync().catch(() => {});

type Student = { id: string; student_name: string; avatar?: string | null };
type Screen =
  | 'checking'
  | 'welcome'
  | 'register'
  | 'verifyOtp'
  | 'login'
  | 'onboarding'
  | 'main'
  | 'paywall'
  | 'transcript'
  | 'liveVoice';

export default function App() {
  const [fontsLoaded] = useFonts({
    Nunito_400Regular,
    Nunito_600SemiBold,
    Nunito_700Bold,
    Nunito_800ExtraBold,
    Nunito_900Black,
  });
  const [screen, setScreen] = useState<Screen>('checking');
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState('');
  const [activeStudent, setActiveStudent] = useState<Student | null>(null);
  const [activeThread, setActiveThread] = useState<{ id: string; title: string } | null>(null);
  const [initialCallMode, setInitialCallMode] = useState<'voice' | 'video'>('voice');
  const [shellTab, setShellTab] = useState<'home' | 'chat' | 'call' | 'parents'>('home');
  const [limitBanner, setLimitBanner] = useState<string | null>(null);
  const [paywallRequiresGate, setPaywallRequiresGate] = useState<boolean>(false);
  const [homeTransitionKey, setHomeTransitionKey] = useState<number>(0);
  const [parentsUnlockedFromPaywall, setParentsUnlockedFromPaywall] = useState<boolean>(false);
  const [sessionExpiredMsg, setSessionExpiredMsg] = useState<string | null>(null);

  useEffect(() => {
    console.log('[App.tsx] screen state:', screen, 'activeStudent:', activeStudent?.id);
  }, [screen, activeStudent]);

  // Register global 401-auto-logout: clears session and returns to login with a banner
  useEffect(() => {
    setSessionExpiredHandler(() => {
      setActiveStudent(null);
      setActiveThread(null);
      setLimitBanner(null);
      setSessionExpiredMsg('Your session expired. Please log in again.');
      setScreen('login');
    });
  }, []);
  // Bumped after a successful purchase so mounted screens re-check the plan.
  const [billingVersion, setBillingVersion] = useState(0);

  // Hide native splash screen once fonts are loaded to reveal the animated loading view
  useEffect(() => {
    if (fontsLoaded) {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [fontsLoaded]);

  // Auth check with minimum 1.2s display for the animated loading view
  useEffect(() => {
    let isMounted = true;
    const startTime = Date.now();

    (async () => {
      await loadSavedApiUrl();
      const token = await getToken();

      const elapsed = Date.now() - startTime;
      const minDisplay = 1200; // minimum display time per Step 7.2
      const remaining = Math.max(0, minDisplay - elapsed);

      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }

      if (isMounted) {
        if (token) {
          const inactiveTooLong = await isInactivityExpired();
          if (inactiveTooLong) {
            await clearToken();
            setActiveStudent(null);
            setScreen('welcome');
            return;
          }
          await touchLastActive();
          try {
            const students = await getStudents(35000);
            if (students && students.length > 0) {
              setActiveStudent(null);
              setScreen('main');
            } else {
              setScreen('onboarding');
            }
          } catch {
            // Keep session on cold-start / network error so MainShellScreen shows Retry UI
            setScreen('main');
          }
        } else {
          setScreen('welcome');
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, []);

  // Track app activity for the 3-month (90-day) inactivity timeout
  useEffect(() => {
    const sub = AppState.addEventListener('change', async (nextState) => {
      if (nextState === 'active') {
        const token = await getToken();
        if (!token) return;
        const inactiveTooLong = await isInactivityExpired();
        if (inactiveTooLong) {
          await clearToken();
          setActiveStudent(null);
          setActiveThread(null);
          setLimitBanner(null);
          setSessionExpiredMsg('You were signed out after 3 months of inactivity. Please log in again.');
          setScreen('login');
        } else {
          await touchLastActive();
        }
      }
    });
    return () => sub.remove();
  }, []);

  // Hardware back button on Android
  useEffect(() => {
    const onBackPress = () => {
      if (screen === 'liveVoice') {
        setHomeTransitionKey((k) => k + 1);
        setShellTab('home');
        setScreen('main');
        return true;
      }
      if (screen === 'transcript') {
        setActiveThread(null);
        setScreen('main');
        return true;
      }
      if (screen === 'paywall') {
        setLimitBanner(null);
        if (paywallRequiresGate) {
          setHomeTransitionKey((k) => k + 1);
          setShellTab('home');
        }
        setScreen('main');
        return true;
      }
      if (screen === 'verifyOtp') {
        setScreen('register');
        return true;
      }
      if (screen === 'onboarding') {
        return true;
      }
      if (screen === 'login' || screen === 'register') {
        setScreen('welcome');
        return true;
      }
      return false; // On 'welcome' or 'main', let shell handle tab or OS exit app
    };
    const sub = BackHandler.addEventListener('hardwareBackPress', onBackPress);
    return () => sub.remove();
  }, [screen, paywallRequiresGate]);

  const resetShellToKidsHome = () => {
    setShellTab('home');
    setParentsUnlockedFromPaywall(false);
    setPaywallRequiresGate(false);
    setLimitBanner(null);
    setHomeTransitionKey((k) => k + 1);
  };

  const handleLimitReached = (reason?: string) => {
    setLimitBanner(reason || 'Weekly free limit reached! Ask a parent to unlock Kidsko Premium.');
    setPaywallRequiresGate(true);
    setScreen('paywall');
  };

  const renderContent = () => {
    if (screen === 'checking' || !fontsLoaded) {
      return (
        <View style={styles.splashContainer}>
          <LinearGradient
            colors={gradients.splash.colors}
            start={gradients.splash.start}
            end={gradients.splash.end}
            style={StyleSheet.absoluteFill}
          />

          {/* Decorative soft corner circles (no blur per Section 5 spec) */}
          <View style={styles.topRightCircle} pointerEvents="none" />
          <View style={styles.bottomLeftCircle} pointerEvents="none" />

          {/* Floating stars */}
          <FloatStar delay={0} style={styles.starTopLeft}>
            <Text style={styles.starEmoji}>✨</Text>
          </FloatStar>
          <FloatStar delay={400} style={styles.starTopRight}>
            <Text style={styles.starEmoji}>🌟</Text>
          </FloatStar>
          <FloatStar delay={800} style={styles.starMidRight}>
            <Text style={styles.starEmoji}>⭐</Text>
          </FloatStar>

          <View style={styles.splashContent}>
            <Bounce>
              <Mascot size="l" />
            </Bounce>
            <Text style={styles.splashTitle}>
              Kidsko<Text style={styles.splashTitleAi}>.ai</Text>
            </Text>
            <Text style={styles.splashSubtitle}>
              {'Your friendly AI teacher! 🎓\nAsk me anything, anytime!'}
            </Text>
            <View style={styles.loadBarWrapper}>
              <LoadBar duration={1200} color={colors.coralStrong} />
            </View>
          </View>
        </View>
      );
    }

    if (screen === 'welcome') {
      return (
        <FadeSlideIn key='welcome' duration={220} style={{ flex: 1 }}>
          <WelcomeScreen
          onStartLearning={() => setScreen('register')}
          onGoToLogin={() => setScreen('login')}
        />
        </FadeSlideIn>
      );
    }

    if (screen === 'register') {
      return (
        <FadeSlideIn key='register' duration={220} style={{ flex: 1 }}>
          <RegisterScreen
            onRegistered={async () => {
              resetShellToKidsHome();
              try {
                const students = await getStudents();
                if (students && students.length > 0) {
                  setActiveStudent(students[0]);
                  setScreen('main');
                } else {
                  setScreen('onboarding');
                }
              } catch {
                setScreen('onboarding');
              }
            }}
            onRequireVerification={(email) => {
              setPendingVerificationEmail(email);
              setScreen('verifyOtp');
            }}
            onGoToLogin={() => setScreen('login')}
          />
        </FadeSlideIn>
      );
    }

    if (screen === 'verifyOtp') {
      return (
        <FadeSlideIn key='verifyOtp' duration={220} style={{ flex: 1 }}>
          <VerifyOtpScreen
            email={pendingVerificationEmail}
            onVerified={async () => {
              resetShellToKidsHome();
              try {
                const students = await getStudents();
                if (students && students.length > 0) {
                  setActiveStudent(students[0]);
                  setScreen('main');
                } else {
                  setScreen('onboarding');
                }
              } catch {
                setScreen('onboarding');
              }
            }}
            onBack={() => setScreen('register')}
          />
        </FadeSlideIn>
      );
    }

    if (screen === 'login') {
      return (
        <FadeSlideIn key='login' duration={220} style={{ flex: 1 }}>
          <LoginScreen
            onLoggedIn={async () => {
              setSessionExpiredMsg(null);
              resetShellToKidsHome();
              try {
                const students = await getStudents(35000);
                if (students && students.length > 0) {
                  setActiveStudent(null);
                  setScreen('main');
                } else {
                  setScreen('onboarding');
                }
              } catch {
                setScreen('main');
              }
            }}
            onGoToRegister={() => setScreen('register')}
            sessionNote={sessionExpiredMsg}
          />
        </FadeSlideIn>
      );
    }

    if (screen === 'onboarding') {
      return (
        <FadeSlideIn key='onboarding' duration={220} style={{ flex: 1 }}>
          <OnboardingScreen
            onFinish={(student) => {
              setActiveStudent(student);
              resetShellToKidsHome();
              setScreen('main');
            }}
          />
        </FadeSlideIn>
      );
    }

    // Authenticated screens: keep MainShellScreen mounted in background so calls/transcripts/paywall don't drop chat state
    return (
      <FadeSlideIn key='auth-stack' duration={220} style={{ flex: 1 }}>
      <View style={{ flex: 1 }}>
        <View style={[{ flex: 1 }, screen !== 'main' && { display: 'none' }]}>
          <MainShellScreen
            initialStudent={activeStudent}
            forcedTab={shellTab}
            onTabChange={(t) => {
              setParentsUnlockedFromPaywall(false);
              setShellTab(t);
            }}
            onLogout={() => {
              resetShellToKidsHome();
              setActiveStudent(null);
              setActiveThread(null);
              setScreen('welcome');
            }}
            onOpenPaywall={() => {
              setLimitBanner(null);
              setPaywallRequiresGate(false);
              setScreen('paywall');
            }}
            onOpenTranscript={(student, thread) => {
              setActiveStudent(student);
              setActiveThread(thread || null);
              setScreen('transcript');
            }}
            onStartCall={(student, mode = 'voice') => {
              setActiveStudent(student);
              setInitialCallMode(mode);
              setScreen('liveVoice');
            }}
            onLimitReached={handleLimitReached}
            billingVersion={billingVersion}
            homeTransitionKey={homeTransitionKey}
            parentsInitiallyUnlocked={parentsUnlockedFromPaywall}
          />
        </View>

        {screen === 'paywall' && (
          <PaywallScreen
            limitBanner={limitBanner}
            requireParentalGate={paywallRequiresGate}
            onOpenParentsDashboard={
              paywallRequiresGate
                ? () => {
                    setLimitBanner(null);
                    setParentsUnlockedFromPaywall(true);
                    setShellTab('parents');
                    setScreen('main');
                  }
                : undefined
            }
            onBack={() => {
              setLimitBanner(null);
              if (paywallRequiresGate) {
                setHomeTransitionKey((k) => k + 1);
                setShellTab('home');
              }
              setScreen('main');
            }}
            onPurchased={() => {
              setLimitBanner(null);
              setBillingVersion((v) => v + 1);
              setScreen('main');
            }}
          />
        )}

        {screen === 'transcript' && activeStudent && (
          <TranscriptScreen
            studentId={activeStudent.id}
            studentName={activeStudent.student_name}
            threadId={activeThread?.id}
            threadTitle={activeThread?.title}
            onBack={() => {
              setActiveThread(null);
              setScreen('main');
            }}
          />
        )}

        {screen === 'liveVoice' && activeStudent && (
          <LiveVoiceScreen
            studentId={activeStudent.id}
            studentName={activeStudent.student_name}
            initialMode={initialCallMode}
            onBack={() => {
              setHomeTransitionKey((k) => k + 1);
              setShellTab('home');
              setScreen('main');
            }}
            onLimitReached={handleLimitReached}
          />
        )}
      </View>
      </FadeSlideIn>
    );
  };

  return (
    <SafeAreaProvider style={{ flex: 1, backgroundColor: colors.background }}>
      {renderContent()}
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  splashContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  topRightCircle: {
    position: 'absolute',
    top: -40,
    right: -40,
    width: 220,
    height: 220,
    borderRadius: 110,
    backgroundColor: 'rgba(255, 107, 107, 0.12)',
  },
  bottomLeftCircle: {
    position: 'absolute',
    bottom: 120,
    left: -40,
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: 'rgba(78, 205, 196, 0.12)',
  },
  starTopLeft: {
    position: 'absolute',
    top: 96,
    left: 28,
    zIndex: 2,
    opacity: 0.8,
  },
  starTopRight: {
    position: 'absolute',
    top: 86,
    right: 44,
    zIndex: 2,
    opacity: 0.8,
  },
  starMidRight: {
    position: 'absolute',
    top: 144,
    right: 24,
    zIndex: 2,
    opacity: 0.8,
  },
  starEmoji: {
    fontSize: 26,
  },
  splashContent: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    zIndex: 3,
  },
  splashTitle: {
    fontSize: 42,
    fontFamily: fontFamilies.black,
    color: colors.text,
    marginTop: 20,
    letterSpacing: -1,
    lineHeight: 48,
  },
  splashTitleAi: {
    color: colors.coral,
  },
  splashSubtitle: {
    fontSize: 15,
    fontFamily: fontFamilies.bold,
    color: colors.subtext,
    textAlign: 'center',
    lineHeight: 24,
    marginTop: 10,
    marginBottom: 28,
  },
  loadBarWrapper: {
    width: 160,
    marginTop: 8,
  },
});