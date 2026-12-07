// @bkdash/firebase — the optional Firebase Admin SDK (P0.7): validated
// credential configuration, one initialised app and Cloud Messaging.

export {
  FIREBASE_CONFIG,
  loadFirebaseConfig,
  type FirebaseConfig,
  type FirebaseCredential,
  type FirebaseEnv,
  type FirebaseServiceAccount,
} from './firebase.config.js';
export { appOptions, FirebaseService } from './firebase.service.js';
export { FirebaseModule } from './firebase.module.js';
