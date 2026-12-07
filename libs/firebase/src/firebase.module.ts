import { Module, type DynamicModule } from '@nestjs/common';
import {
  FIREBASE_CONFIG,
  type FirebaseConfig,
} from './firebase.config.js';
import { FirebaseService } from './firebase.service.js';

/**
 * Provides the Firebase Admin SDK when the deployment configured it.
 *
 * The module is imported conditionally — `AppModule` adds it only when
 * `loadFirebaseConfig()` returned a value — so a brokerless or
 * Firebase-less boot has no provider and no credential requirement. The
 * consuming service injects {@link FirebaseService} without `@Optional()` only
 * in the same condition, exactly like the notification stack.
 */
@Module({})
export class FirebaseModule {
  static forRoot(config: FirebaseConfig): DynamicModule {
    return {
      module: FirebaseModule,
      providers: [
        { provide: FIREBASE_CONFIG, useValue: config },
        FirebaseService,
      ],
      exports: [FirebaseService],
    };
  }
}
