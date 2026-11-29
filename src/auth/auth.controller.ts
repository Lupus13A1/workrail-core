import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { FirebaseService } from '../firebase/firebase.service';
import { AuthService, SessionResult } from './auth.service';
import { FirebaseIdentityClient } from './firebase-identity.client';
import {
  assertAllowedProvider,
  clearRefreshCookie,
  mapTokenVerifyError,
  readRefreshCookie,
  setNoStore,
  setRefreshCookie,
} from './auth.constants';
import { CurrentUser, Public, Roles } from '../common/decorators/auth.decorators';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { Role } from '../common/role.enum';
import { SetRoleDto } from './dto/set-role.dto';
import { GoogleLoginDto, LoginDto, RefreshTokenDto, RegisterDto, SessionDto } from './dto/auth.dto';
import { buildAvatarSeed, resolveImage } from '../helper/image';

@Throttle({ default: { limit: 10, ttl: 60_000 } })
@Controller('/api/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly firebase: FirebaseService,
    private readonly identity: FirebaseIdentityClient,
  ) {}

  @Public()
  @Post('/register')
  async register(@Body() dto: RegisterDto, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const firstName = this.requireText(dto.firstName, 'firstName');
    const lastName = this.requireText(dto.lastName, 'lastName');
    const orgName = this.optionalText(dto.orgName, 'orgName');

    const hasIdToken = Boolean(dto.idToken?.trim());
    const hasCredentials = Boolean(dto.email?.trim() || dto.password);

    if (hasIdToken && hasCredentials) {
      throw new BadRequestException({
        code: 'AMBIGUOUS_REGISTER_PAYLOAD',
        message: 'Provide either idToken OR email and password, not both',
      });
    }

    if (hasIdToken) {
      const decoded = await this.verifyToken(dto.idToken!.trim(), 'password');
      const existing = await this.firebase.db.ref(`users/${decoded.uid}`).get();
      if (existing.exists()) {
        throw new ConflictException({ code: 'USER_ALREADY_REGISTERED', message: 'Account is already registered' });
      }
      const result = await this.auth.registerWithVerifiedToken(decoded, { firstName, lastName, orgName });
      return this.finalizeSession(res, result);
    }

    const email = this.requireText(dto.email, 'email').toLowerCase();
    const password = this.requireText(dto.password, 'password');

    this.requireIdentityConfig();
    await this.assertEmailAvailable(email);

    const result = await this.auth.registerWithEmailPassword({ email, password, firstName, lastName, orgName });
    return this.finalizeSession(res, result);
  }

  @Public()
  @Post('/login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const email = this.requireText(dto.email, 'email').toLowerCase();
    const password = this.requireText(dto.password, 'password');

    this.requireIdentityConfig();
    const result = await this.auth.login({ email, password });
    return this.finalizeSession(res, result);
  }

  @Public()
  @Post('/google')
  @HttpCode(HttpStatus.OK)
  async google(@Body() dto: GoogleLoginDto, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const orgName = this.optionalText(dto.orgName, 'orgName');
    const idToken = dto.idToken?.trim();
    const googleIdToken = dto.googleIdToken?.trim();
    const googleAccessToken = dto.googleAccessToken?.trim();

    const count = [idToken, googleIdToken, googleAccessToken].filter(Boolean).length;
    if (count !== 1) {
      throw new BadRequestException({
        code: 'INVALID_GOOGLE_CREDENTIAL',
        message: 'Provide exactly one of idToken, googleIdToken, or googleAccessToken',
      });
    }

    if (idToken) {
      const decoded = await this.verifyToken(idToken, 'google.com');
      const result = await this.auth.googleWithVerifiedToken(decoded, { orgName });
      return this.finalizeSession(res, result);
    }

    this.requireIdentityConfig();
    const result = await this.auth.googleWithOAuthCredential({ googleIdToken, googleAccessToken, orgName });
    return this.finalizeSession(res, result);
  }

  @Public()
  @Post('/session')
  @HttpCode(HttpStatus.OK)
  async session(@Body() dto: SessionDto, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const idToken = this.requireText(dto.idToken, 'idToken');
    const firstName = this.optionalText(dto.firstName, 'firstName');
    const lastName = this.optionalText(dto.lastName, 'lastName');

    const decoded = await this.verifyToken(idToken);
    const result = await this.auth.sessionWithVerifiedToken(decoded, { firstName, lastName });
    return this.finalizeSession(res, result);
  }

  @Public()
  @Post('/refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Body() dto: RefreshTokenDto, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const token = readRefreshCookie(req) || dto?.refreshToken?.trim();
    if (!token) {
      throw new UnauthorizedException({
        code: 'MISSING_REFRESH_TOKEN',
        message: 'Refresh token cookie is missing, please sign in again',
      });
    }

    this.requireIdentityConfig();
    const refreshed = await this.auth.refresh(token);
    setRefreshCookie(res, refreshed.refreshToken);
    return {
      accessToken: refreshed.idToken,
      expiresIn: refreshed.expiresIn,
    };
  }

  @Post('/logout')
  @HttpCode(HttpStatus.OK)
  async logout(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    clearRefreshCookie(res);
    await this.assertUserExists(user.uid);
    return this.auth.logout(user.uid);
  }

  @Post('/role')
  @Roles(Role.Admin)
  async setRole(@CurrentUser() user: AuthUser, @Body() dto: SetRoleDto) {
    const targetUid = this.requireText(dto.uid, 'uid');
    if (targetUid === user.uid && dto.role !== Role.Admin) {
      throw new BadRequestException({
        code: 'SELF_ROLE_DEMOTION_FORBIDDEN',
        message: 'Cannot remove your own admin role',
      });
    }

    await this.assertUserExists(targetUid);
    return this.auth.setRole(targetUid, dto.role);
  }

  @Get('/me')
  async me(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    setNoStore(res);
    const snap = await this.firebase.db.ref(`users/${user.uid}`).get();
    const profile = snap.val();
    const name = profile?.fullName ?? user.name ?? null;
    const email = profile?.email ?? user.email ?? null;
    return {
      uid: user.uid,
      email,
      name,
      photoURL: resolveImage(profile?.photoURL ?? user.picture, buildAvatarSeed(name, email)),
      provider: user.firebase?.sign_in_provider ?? null,
      role: user.role ?? Role.User,
    };
  }

  private finalizeSession(res: Response, { refreshToken, ...payload }: SessionResult) {
    if (refreshToken) {
      setRefreshCookie(res, refreshToken);
    }
    return payload;
  }

  private requireText(value: string | undefined, field: string): string {
    const trimmed = value?.trim();
    if (!trimmed) {
      throw new BadRequestException({ code: 'INVALID_INPUT', message: `${field} is required` });
    }
    return trimmed;
  }

  private optionalText(value: string | undefined, field: string): string | undefined {
    if (value === undefined) return undefined;
    return this.requireText(value, field);
  }

  private requireIdentityConfig(): void {
    if (!this.identity.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'AUTH_PROVIDER_UNCONFIGURED',
        message: 'FIREBASE_WEB_API_KEY is not configured on the server',
      });
    }
  }

  private async verifyToken(idToken: string, expectedProvider?: string): Promise<DecodedIdToken> {
    const decoded = await this.firebase.verifyIdToken(idToken).catch(mapTokenVerifyError);
    assertAllowedProvider(decoded, expectedProvider);
    return decoded;
  }

  private async assertEmailAvailable(email: string): Promise<void> {
    try {
      await this.firebase.auth.getUserByEmail(email);
      throw new ConflictException({ code: 'EMAIL_EXISTS', message: 'Email is already registered' });
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      if (err?.code === 'auth/user-not-found') return;
      throw new BadRequestException({ code: 'INVALID_EMAIL', message: 'Email address is invalid' });
    }
  }

  private async assertUserExists(uid: string): Promise<void> {
    try {
      await this.firebase.auth.getUser(uid);
    } catch (err: any) {
      if (err?.code === 'auth/user-not-found') {
        throw new NotFoundException({ code: 'USER_NOT_FOUND', message: `User '${uid}' not found` });
      }
      throw err;
    }
  }
}
