import AsyncStorage from '@react-native-async-storage/async-storage';
import { Link, useRouter } from 'expo-router';
import {
  GoogleAuthProvider,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  User,
} from 'firebase/auth';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { auth } from '../firebase';

const GOOGLE_WEB_CLIENT_ID =
  '659773105401-2pb5ef8c61qem8gqg4k5dvkh0sfeltcq.apps.googleusercontent.com';

const SESSION_STORAGE_KEY = '@mybudget_auth_session_v1';
const ONBOARDING_COMPLETED_KEY = '@mybudget_onboarding_completed_v1';

function getUserSessionKey(uid: string): string {
  return `${SESSION_STORAGE_KEY}_${uid}`;
}

interface NativeGoogleSigninModule {
  configure: (config: { webClientId: string; offlineAccess?: boolean }) => void;
  hasPlayServices: (opts?: { showPlayServicesUpdateDialog?: boolean }) => Promise<boolean>;
  signOut: () => Promise<null>;
  signIn: () => Promise<{
    type?: string;
    idToken?: string | null;
    data?: { idToken?: string | null; user?: { photo?: string | null; name?: string | null } };
    user?: { photo?: string | null; name?: string | null };
  }>;
}

let NativeGoogleSignin: NativeGoogleSigninModule | null = null;
let nativeStatusCodes: Record<string, string> | null = null;

if (Platform.OS !== 'web') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const googleSignInPkg = require('@react-native-google-signin/google-signin');
    NativeGoogleSignin = googleSignInPkg.GoogleSignin as NativeGoogleSigninModule;
    nativeStatusCodes = googleSignInPkg.statusCodes as Record<string, string>;
  } catch (e) {
    console.log('GoogleSignin native module unavailable:', e);
  }
}

export default function LoginScreen() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>('');

  useEffect(() => {
    if (Platform.OS !== 'web' && NativeGoogleSignin) {
      try {
        NativeGoogleSignin.configure({
          webClientId: GOOGLE_WEB_CLIENT_ID,
          offlineAccess: true,
        });
      } catch (e) {
        console.log('GoogleSignin configure warning:', e);
      }
    }
  }, []);

  const persistSessionPhoto = async (
    user: User,
    fallbackPhoto?: string | null,
    fallbackName?: string | null
  ) => {
    const providerPhoto = user.providerData?.find((p) => p?.photoURL)?.photoURL;
    const photoUrl = user.photoURL || providerPhoto || fallbackPhoto || null;
    const displayName = user.displayName || fallbackName || null;

    try {
      const existingRaw = await AsyncStorage.getItem(SESSION_STORAGE_KEY);
      const existing = existingRaw ? JSON.parse(existingRaw) : {};
      await AsyncStorage.multiSet([
        [
          SESSION_STORAGE_KEY,
          JSON.stringify({
            ...existing,
            mode: 'registered',
            userId: user.uid,
            email: user.email ?? null,
            displayName,
            photoURL: photoUrl,
            updatedAt: new Date().toISOString(),
          }),
        ],
        [
          getUserSessionKey(user.uid),
          JSON.stringify({
          mode: 'registered',
          userId: user.uid,
          email: user.email ?? null,
          displayName,
          photoURL: photoUrl,
          updatedAt: new Date().toISOString(),
          }),
        ],
        [ONBOARDING_COMPLETED_KEY, 'true'],
      ]);
    } catch {
      // ignore storage write error
    }
  };

  const finalizeRegisteredLogin = async (
    user: User,
    fallbackPhoto?: string | null,
    fallbackName?: string | null
  ) => {
    setStatusMessage('Signing in & syncing cloud data...');
    await persistSessionPhoto(user, fallbackPhoto, fallbackName);
  };

  const handleLogin = async () => {
    if (!email.trim() || !password) {
      Alert.alert('Required', 'Email and password are required.');
      return;
    }

    setLoading(true);
    setStatusMessage('Signing in...');

    try {
      const userCred = await signInWithEmailAndPassword(
        auth,
        email.trim(),
        password
      );

      await finalizeRegisteredLogin(userCred.user);
      router.replace('/');
    } catch (error: unknown) {
      const firebaseErr = error as { code?: string; message?: string };
      const messages: Record<string, string> = {
        'auth/invalid-email': 'Invalid email address.',
        'auth/invalid-credential': 'Incorrect email or password.',
        'auth/user-disabled': 'This account has been disabled.',
        'auth/too-many-requests': 'Too many attempts. Try again later.',
        'auth/network-request-failed': 'Network connection failed.',
      };

      Alert.alert(
        'Login Failed',
        (firebaseErr.code && messages[firebaseErr.code]) ||
          firebaseErr.message ||
          'Unable to login.'
      );
    } finally {
      setLoading(false);
      setStatusMessage('');
    }
  };

  const handleGoogleLogin = async () => {
    setLoading(true);
    setStatusMessage('Connecting to Google...');

    try {
      if (Platform.OS === 'web') {
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });

        const webCred = await signInWithPopup(auth, provider);
        await finalizeRegisteredLogin(webCred.user);
        router.replace('/');
        return;
      }

      if (!NativeGoogleSignin) {
        throw new Error(
          'Google Sign-In native module is not available in this build.'
        );
      }

      await NativeGoogleSignin.hasPlayServices({
        showPlayServicesUpdateDialog: true,
      });

      try {
        await NativeGoogleSignin.signOut();
      } catch {
        // Ignore if no previous session
      }

      const signInResult = await NativeGoogleSignin.signIn();

      if (signInResult?.type === 'cancelled') {
        return;
      }

      const idToken =
        signInResult?.data?.idToken ?? signInResult?.idToken ?? null;
      const googlePhoto =
        signInResult?.data?.user?.photo ?? signInResult?.user?.photo ?? null;
      const googleName =
        signInResult?.data?.user?.name ?? signInResult?.user?.name ?? null;

      if (!idToken) {
        throw new Error('Google ID Token পাওয়া যায়নি।');
      }

      const googleCredential = GoogleAuthProvider.credential(idToken);
      const userCred = await signInWithCredential(auth, googleCredential);

      await finalizeRegisteredLogin(userCred.user, googlePhoto, googleName);
      router.replace('/');
    } catch (error: unknown) {
      const errObj = error as { code?: string; message?: string };
      if (
        nativeStatusCodes &&
        errObj?.code === nativeStatusCodes.SIGN_IN_CANCELLED
      ) {
        return;
      }

      Alert.alert(
        'Google Login Failed',
        errObj?.message || 'Unable to sign in with Google.'
      );
    } finally {
      setLoading(false);
      setStatusMessage('');
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.logoBox}>
          <Text style={styles.logoIcon}>💰</Text>
        </View>

        <Text style={styles.logo}>My Budget</Text>
        <Text style={styles.tagline}>Manage your money, your way.</Text>

        <View style={styles.card}>
          <Text style={styles.heading}>Welcome Back!</Text>
          <Text style={styles.subtitle}>Sign in to continue</Text>

          <Text style={styles.label}>Email Address</Text>
          <TextInput
            style={styles.input}
            placeholder="Enter your email"
            placeholderTextColor="#9CA3AF"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
          />

          <Text style={styles.label}>Password</Text>
          <View style={styles.passwordBox}>
            <TextInput
              style={styles.passwordInput}
              placeholder="Enter your password"
              placeholderTextColor="#9CA3AF"
              value={password}
              onChangeText={setPassword}
              secureTextEntry={!showPassword}
              autoCapitalize="none"
            />

            <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
              <Text style={styles.showText}>
                {showPassword ? 'Hide' : 'Show'}
              </Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={styles.forgotButton}
            onPress={() => router.push('/forgot-password')}
          >
            <Text style={styles.forgotText}>Forgot Password?</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.button, loading && styles.disabledButton]}
            onPress={() => void handleLogin()}
            disabled={loading}
          >
            {loading ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator color="#FFFFFF" />
                {!!statusMessage && (
                  <Text style={styles.loadingText}>{statusMessage}</Text>
                )}
              </View>
            ) : (
              <Text style={styles.buttonText}>Sign In</Text>
            )}
          </TouchableOpacity>

          <View style={styles.dividerRow}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>OR</Text>
            <View style={styles.dividerLine} />
          </View>

          <TouchableOpacity
            style={[styles.googleButton, loading && styles.disabledButton]}
            onPress={() => void handleGoogleLogin()}
            disabled={loading}
          >
            <Text style={styles.googleButtonText}>Continue with Google</Text>
          </TouchableOpacity>

          <View style={styles.signupRow}>
            <Text style={styles.normalText}>Don&apos;t have an account? </Text>
            <Link href="/register" style={styles.link}>
              Sign Up
            </Link>
          </View>
        </View>

        <Text style={styles.footer}>Secure login powered by Firebase</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F7F9FC' },
  content: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  logoBox: {
    alignSelf: 'center',
    width: 68,
    height: 68,
    borderRadius: 20,
    backgroundColor: '#E4EDFF',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  logoIcon: { fontSize: 34 },
  logo: {
    fontSize: 27,
    fontWeight: 'bold',
    color: '#172554',
    textAlign: 'center',
  },
  tagline: {
    color: '#64748B',
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 28,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 22,
  },
  heading: { fontSize: 25, fontWeight: 'bold', color: '#172554' },
  subtitle: { color: '#64748B', marginTop: 6, marginBottom: 25 },
  label: {
    color: '#334155',
    fontWeight: '600',
    marginBottom: 8,
    marginTop: 14,
  },
  input: {
    height: 52,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 14,
    color: '#111827',
  },
  passwordBox: {
    height: 52,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
  },
  passwordInput: { flex: 1, color: '#111827' },
  showText: { color: '#2563EB', fontWeight: '600', padding: 5 },
  forgotButton: {
    alignSelf: 'flex-end',
    marginTop: 15,
    marginBottom: 22,
  },
  forgotText: { color: '#2563EB', fontWeight: '600' },
  button: {
    height: 54,
    borderRadius: 12,
    backgroundColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  loadingText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 18,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#E2E8F0',
  },
  dividerText: {
    marginHorizontal: 12,
    color: '#64748B',
    fontSize: 13,
    fontWeight: '600',
  },
  googleButton: {
    height: 52,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  googleButtonText: {
    color: '#172554',
    fontSize: 16,
    fontWeight: '700',
  },
  disabledButton: { opacity: 0.6 },
  buttonText: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: 'bold',
  },
  signupRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 24,
  },
  normalText: { color: '#64748B' },
  link: { color: '#2563EB', fontWeight: 'bold' },
  footer: {
    color: '#94A3B8',
    textAlign: 'center',
    fontSize: 12,
    marginTop: 24,
  },
});