import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FirebaseService } from '../firebase/firebase.service';
import { Role } from '../common/role.enum';
import { AuthTokens, FirebaseIdentityClient } from './firebase-identity.client';
import { assertAllowedProvider, mapTokenVerifyError } from './auth.constants';
import { GoogleLoginDto, LoginDto } from './dto/auth.dto';
import { buildAvatarSeed, isBlankImage, isDefaultInitialsAvatar, resolveImage } from '../helper/image';
import {
  UserRecord,
  buildDefaultOrg,
  buildUserRecord,
  defaultOrgName,
  newId,
  splitName,
} from '../helper/user-profile';

export interface ProfileHints {
  firstName?: string;
  lastName?: string;
  orgName?: string;
}

export interface ServerRegisterInput {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  orgName?: string;
}

export interface SessionResult {
  user: {
    id: string;
    email: string | null;
    firstName: string;
    lastName: string;
    fullName: string;
    initials: string;
    avatarColor: string;
    photoURL: string;
    activeOrgId: string | null;
    emailVerified: boolean;
    role: Role;
  };
  activeOrg: { id: string; name: string; slug: string; role: string; joinedAt: number } | null;
  orgs: Array<{ id: string; name: string; slug: string; role: string; joinedAt: number }>;
  isNewUser: boolean;
  accessToken?: string;
  expiresIn?: number;
  refreshToken?: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly identity: FirebaseIdentityClient,
  ) {}

  async registerWithVerifiedToken(decoded: DecodedIdToken, hints: ProfileHints): Promise<SessionResult> {
    const displayName = `${hints.firstName ?? ''} ${hints.lastName ?? ''}`.trim();
    await this.firebase.auth.updateUser(decoded.uid, { displayName }).catch((err) => this.throwAdminError(err));
    return this.buildSession(decoded, hints);
  }

  async registerWithEmailPassword(input: ServerRegisterInput): Promise<SessionResult> {
    const displayName = `${input.firstName} ${input.lastName}`.trim();
    const { uid } = await this.firebase.auth
      .createUser({ email: input.email, password: input.password, displayName, emailVerified: false })
      .catch((err) => this.throwAdminError(err));

    try {
      const tokens = await this.identity.signInWithPassword(input.email, input.password);
      const decoded = await this.verify(tokens.idToken);
      return await this.buildSession(decoded, input, tokens);
    } catch (err) {
      await this.firebase.auth.deleteUser(uid).catch(() => undefined);
      await this.firebase.db.ref(`users/${uid}`).remove().catch(() => undefined);
      throw err;
    }
  }

  async login(dto: LoginDto): Promise<SessionResult> {
    const tokens = await this.identity.signInWithPassword(dto.email, dto.password);
    const decoded = await this.verify(tokens.idToken);
    return this.buildSession(decoded, {}, tokens);
  }

  async googleWithVerifiedToken(decoded: DecodedIdToken, hints: ProfileHints): Promise<SessionResult> {
    return this.buildSession(decoded, hints);
  }

  async googleWithOAuthCredential(dto: GoogleLoginDto): Promise<SessionResult> {
    const tokens = await this.identity.signInWithGoogle({
      idToken: dto.googleIdToken,
      accessToken: dto.googleAccessToken,
    });
    const decoded = await this.verify(tokens.idToken);
    return this.buildSession(decoded, { orgName: dto.orgName }, tokens);
  }

  async sessionWithVerifiedToken(decoded: DecodedIdToken, hints: ProfileHints): Promise<SessionResult> {
    return this.buildSession(decoded, hints);
  }

  refresh(refreshToken: string) {
    return this.identity.refresh(refreshToken);
  }

  async logout(uid: string) {
    await this.firebase.auth.revokeRefreshTokens(uid).catch((err) => this.throwAdminError(err));
    return { success: true };
  }

  async setRole(uid: string, role: Role) {
    await this.firebase.auth.setCustomUserClaims(uid, { role }).catch((err) => this.throwAdminError(err));
    await this.firebase.auth.revokeRefreshTokens(uid).catch((err) => this.throwAdminError(err));
    return { uid, role };
  }

  private async verify(idToken: string): Promise<DecodedIdToken> {
    const decoded = await this.firebase.verifyIdToken(idToken).catch(mapTokenVerifyError);
    assertAllowedProvider(decoded);
    return decoded;
  }

  private async buildSession(decoded: DecodedIdToken, hints: ProfileHints, tokens?: AuthTokens): Promise<SessionResult> {
    const { uid } = decoded;
    const provider = decoded.firebase?.sign_in_provider ?? 'unknown';
    const now = Date.now();
    const userRef = this.firebase.db.ref(`users/${uid}`);

    const fromToken = splitName(decoded.name as string | undefined);
    const firstName = hints.firstName || fromToken.firstName;
    const lastName = hints.lastName || fromToken.lastName;
    const orgId = newId('org');

    const draft = buildUserRecord({
      uid,
      email: decoded.email,
      firstName,
      lastName,
      photoURL: decoded.picture,
      authProviders: [provider],
      orgId,
      now,
    });

    const tx = await userRef.transaction((current) => (current === null ? draft : undefined));
    const isNewUser = tx.committed;
    let user: UserRecord;

    if (isNewUser) {
      user = draft;
      const orgName = hints.orgName ?? defaultOrgName(draft.firstName);
      await this.firebase.db.ref(`orgs/${orgId}`).update(buildDefaultOrg(orgId, uid, orgName, now));
    } else {
      user = tx.snapshot.val() as UserRecord;
      const providers = Array.from(new Set([...(user.authProviders ?? []), provider]));
      const patch: Partial<UserRecord> = { authProviders: providers, lastLoginAt: now };

      if (isBlankImage(user.photoURL) || (isDefaultInitialsAvatar(user.photoURL) && !isBlankImage(decoded.picture))) {
        patch.photoURL = resolveImage(decoded.picture, buildAvatarSeed(user.fullName, user.email));
      }

      await userRef.update(patch);
      user = { ...user, ...patch };
    }

    const orgs = await this.loadOrgs(uid, user.orgs ?? {});
    const activeOrg = orgs.find((o) => o.id === user.activeOrgId) ?? orgs[0] ?? null;

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        fullName: user.fullName,
        initials: user.initials,
        avatarColor: user.avatarColor,
        photoURL: user.photoURL,
        activeOrgId: activeOrg?.id ?? user.activeOrgId,
        emailVerified: decoded.email_verified ?? false,
        role: (decoded.role as Role) ?? Role.User,
      },
      activeOrg,
      orgs,
      isNewUser,
      ...(tokens && {
        accessToken: tokens.idToken,
        expiresIn: tokens.expiresIn,
        refreshToken: tokens.refreshToken,
      }),
    };
  }

  private async loadOrgs(uid: string, memberships: UserRecord['orgs']) {
    const rows = await Promise.all(
      Object.keys(memberships).map(async (id) => {
        const [memberSnap, infoSnap] = await Promise.all([
          this.firebase.db.ref(`orgs/${id}/members/${uid}`).get(),
          this.firebase.db.ref(`orgs/${id}/info`).get(),
        ]);
        const member = memberSnap.val();
        const info = infoSnap.val();
        if (!member || member.status !== 'active' || !info) return null;
        return { id, name: info.name, slug: info.slug, role: member.role, joinedAt: member.joinedAt };
      }),
    );
    return rows.filter((o): o is NonNullable<typeof o> => o !== null);
  }

  private throwAdminError(err: any): never {
    switch (err?.code) {
      case 'auth/email-already-exists':
        throw new ConflictException({ code: 'EMAIL_EXISTS', message: 'Email is already registered' });
      case 'auth/invalid-email':
        throw new BadRequestException({ code: 'INVALID_EMAIL', message: 'Email address is invalid' });
      case 'auth/invalid-password':
        throw new BadRequestException({ code: 'WEAK_PASSWORD', message: 'Password must be at least 6 characters' });
      case 'auth/user-not-found':
        throw new NotFoundException({ code: 'USER_NOT_FOUND', message: 'User account not found' });
      default:
        this.logger.error(err);
        throw new BadRequestException({ code: 'AUTH_ADMIN_ERROR', message: 'Unable to complete authentication action' });
    }
  }
}
