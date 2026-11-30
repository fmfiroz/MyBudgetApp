import AsyncStorage from '@react-native-async-storage/async-storage';
import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  getReactNativePersistence,
  initializeAuth,
} from 'firebase/auth';
import { getFirestore, initializeFirestore } from 'firebase/firestore';

const firebaseConfig = {
  apiKey: 'AIzaSyDnaTf-hlaJqXqnQ8ykRH6mVUEgkXMgYxU',
  authDomain: 'mybudgetapp-ae452.firebaseapp.com',
  projectId: 'mybudgetapp-ae452',
  storageBucket: 'mybudgetapp-ae452.firebasestorage.app',
  messagingSenderId: '659773105401',
  appId: '1:659773105401:web:400912f73e5e54dfdd2e28',
  measurementId: 'G-Z3PVX8VPBG',
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

/** @type {import('firebase/auth').Auth} */
let auth;

try {
  auth = initializeAuth(app, {
    persistence: getReactNativePersistence(AsyncStorage),
  });
} catch {
  auth = getAuth(app);
}

/** @type {import('firebase/firestore').Firestore} */
let db;

try {
  db = initializeFirestore(app, {
    experimentalForceLongPolling: true,
  });
} catch {
  db = getFirestore(app);
}

export { app, auth, db };