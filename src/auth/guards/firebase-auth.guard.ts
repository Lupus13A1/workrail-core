import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FirebaseService } from '../../firebase/firebase.service';
import { IS_PUBLIC_KEY } from '../../common/decorators/auth.decorators';
import { Role } from '../../common/role.enum';
import { assertAllowedProvider, mapTokenVerifyError } from '../auth.constants';

@Injectable()
export class FirebaseAuthGuard implements CanActivate {
  constructor(
    private readonly firebase: FirebaseService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const [scheme, token] = (req.headers.authorization ?? '').trim().split(/\s+/);
    if (scheme !== 'Bearer' || !token) {
      throw new UnauthorizedException({
        code: 'MISSING_BEARER_TOKEN',
        message: 'Authorization header must be Bearer <token>',
      });
    }

    const decoded = await this.firebase.verifyIdToken(token).catch(mapTokenVerifyError);
    assertAllowedProvider(decoded);

    req.user = { ...decoded, role: (decoded.role as Role) ?? Role.User };
    return true;
  }
}
