import { Link, useRouter } from 'expo-router';
import {
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithPopup,
  updateProfile,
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
import { startFirebaseSync, stopFirebaseSync } from '../utils/firebaseSync';

const GOOGLE_WEB_CLIENT_ID =
  '659773105401-2pb5ef8c61qem8gqg4k5dvkh0sfeltcq.apps.googleusercontent.com';

interface NativeGoogleSigninModule {
  configure: (config: { webClientId: string; offlineAccess?: boolean }) => void;
  hasPlayServices: (opts?: { showPlayServicesUpdateDialog?: boolean }) => Promise<boolean>;
  signOut: () => Promise<null>;
  signIn: () => Promise<{
    type?: string;
    idToken?: string | null;
    data?: { idToken?: string | null };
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

export default function RegisterScreen() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);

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

  const completeAccountSetup = async (uid: string) => {
    stopFirebaseSync();
    await startFirebaseSync(uid);
    router.replace('/');
  };

  const handleRegister = async () => {
    if (!name.trim() || !email.trim() || !password || !confirmPassword) {
      Alert.alert('Required', 'Please complete all fields.');
      return;
    }

    if (password.length < 6) {
      Alert.alert(
        'Invalid Password',
        'Password must be at least 6 characters.'
      );
      return;
    }

    if (password !== confirmPassword) {
      Alert.alert('Password Mismatch', 'Passwords do not match.');
      return;
    }

    setLoading(true);

    try {
      const trimmedName = name.trim();
      const credential = await createUserWithEmailAndPassword(
        auth,
        email.trim(),
        password
      );

      await updateProfile(credential.user, {
        displayName: trimmedName,
      });
      await credential.user.reload();

      const freshUser = auth.currentUser || credential.user;
      await completeAccountSetup(freshUser.uid);
    } catch (error: any) {
      const messages: Record<string, string> = {
        'auth/email-already-in-use': 'This email is already registered.',
        'auth/invalid-email': 'Invalid email address.',
        'auth/weak-password': 'Please choose a stronger password.',
        'auth/network-request-failed': 'Network connection failed.',
      };

      Alert.alert(
        'Registration Failed',
        messages[error?.code] || error?.message || 'Unable to create account.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleRegister = async () => {
    setLoading(true);

    try {
      if (Platform.OS === 'web') {
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        const webCred = await signInWithPopup(auth, provider);
        await completeAccountSetup(webCred.user.uid);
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

      if (!idToken) {
        throw new Error('Google ID Token পাওয়া যায়নি।');
      }

      const googleCredential = GoogleAuthProvider.credential(idToken);
      const userCred = await signInWithCredential(auth, googleCredential);
      await completeAccountSetup(userCred.user.uid);
    } catch (error: unknown) {
      const errObj = error as { code?: string; message?: string };
      if (
        nativeStatusCodes &&
        errObj?.code === nativeStatusCodes.SIGN_IN_CANCELLED
      ) {
        return;
      }

      Alert.alert(
        'Google Sign-Up Failed',
        errObj?.message || 'Unable to continue with Google.'
      );
    } finally {
      setLoading(false);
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
        <View style={styles.card}>
          <Text style={styles.logo}>My Budget</Text>
          <Text style={styles.heading}>Create Account</Text>
          <Text style={styles.subtitle}>
            Start managing your finances today. Your data stays synced with your account.
          </Text>

          <TouchableOpacity
            style={[styles.googleButton, loading && styles.disabledButton]}
            onPress={() => void handleGoogleRegister()}
            disabled={loading}
          >
            <Text style={styles.googleButtonText}>Continue with Google</Text>
          </TouchableOpacity>

          <View style={styles.dividerRow}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>OR WITH EMAIL</Text>
            <View style={styles.dividerLine} />
          </View>

          <Text style={styles.label}>Full Name</Text>
          <TextInput
            style={styles.input}
            placeholder="Enter your full name"
            value={name}
            onChangeText={setName}
          />

          <Text style={styles.label}>Email Address</Text>
          <TextInput
            style={styles.input}
            placeholder="Enter your email"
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

          <Text style={styles.label}>Confirm Password</Text>
          <TextInput
            style={styles.input}
            placeholder="Confirm your password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry={!showPassword}
            autoCapitalize="none"
          />

          <TouchableOpacity
            style={[styles.button, loading && styles.disabledButton]}
            onPress={() => void handleRegister()}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color="#FFFFFF" />
            ) : (
              <Text style={styles.buttonText}>Create Account & Sync Data</Text>
            )}
          </TouchableOpacity>

          <View style={styles.loginRow}>
            <Text style={styles.normalText}>Already have an account? </Text>
            <Link href="/login" style={styles.link}>
              Sign In
            </Link>
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F7F9FC' },
  content: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 18, padding: 22 },
  logo: {
    color: '#2563EB',
    fontSize: 24,
    fontWeight: 'bold',
    marginBottom: 16,
  },
  heading: { fontSize: 25, fontWeight: 'bold', color: '#172554' },
  subtitle: {
    color: '#64748B',
    marginTop: 6,
    marginBottom: 16,
    lineHeight: 20,
  },
  googleButton: {
    height: 52,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#93C5FD',
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  googleButtonText: {
    color: '#1D4ED8',
    fontSize: 15,
    fontWeight: '700',
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 16,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#E2E8F0',
  },
  dividerText: {
    marginHorizontal: 10,
    color: '#64748B',
    fontSize: 11.5,
    fontWeight: '700',
  },
  label: {
    color: '#334155',
    fontWeight: '600',
    marginTop: 14,
    marginBottom: 8,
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
  button: {
    height: 54,
    borderRadius: 12,
    backgroundColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 24,
  },
  disabledButton: { opacity: 0.6 },
  buttonText: { color: '#FFFFFF', fontSize: 16, fontWeight: 'bold' },
  loginRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 24,
  },
  normalText: { color: '#64748B' },
  link: { color: '#2563EB', fontWeight: 'bold' },
});