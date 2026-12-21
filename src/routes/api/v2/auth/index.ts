import { Context } from 'koa';
import Router from '@koa/router';
import Joi from 'joi';
import social from './social';
import { getManager, getRepository } from 'typeorm';
import { validateBody } from '../../../../lib/utils';
import User from '../../../../entity/User';
import EmailAuth from '../../../../entity/EmailAuth';
import shortid = require('shortid');
import { createAuthEmail } from '../../../../etc/emailTemplates';
import sendMail from '../../../../lib/sendMail';
import {
  generateToken,
  decodeToken,
  setTokenCookie,
  resetTokenCookie,
} from '../../../../lib/token';
import { decode } from 'punycode';
import UserProfile from '../../../../entity/UserProfile';
import VelogConfig from '../../../../entity/VelogConfig';
import UserMeta from '../../../../entity/UserMeta';

const auth = new Router();

/* LOCAL AUTH */

/**
 * Send Auth Email
 *
 * POST /api/v2/auth/sendmail
 * {
 *  email: "public.velopert@gmail.com"
 * }
 */
auth.post('/sendmail', async ctx => {
  type RequestBody = {
    email: string;
  };
  const schema = Joi.object().keys({
    email: Joi.string().email().required(),
  });
  if (!validateBody(ctx, schema)) return false;

  const { email }: RequestBody = ctx.request.body;

  // find user by email
  try {
    const user = await getRepository(User).findOne({
      email: email.toLowerCase(),
    });
    // create email
    const emailAuth = new EmailAuth();
    emailAuth.code = shortid.generate();
    emailAuth.email = email.toLowerCase();
    await getRepository(EmailAuth).save(emailAuth);
    const emailTemplate = createAuthEmail(!!user, emailAuth.code);

    try {
      if (process.env.NODE_ENV === 'development') {
        console.log(
          `Login URL: http://${process.env.CLIENT_V2_HOST}/${
            user ? 'email-login' : 'register'
          }?code=${emailAuth.code}`
        );
      } else {
        await sendMail({
          to: email,
          ...emailTemplate,
          from: 'verify@velog.io',
        });
      }
    } catch (e) {
      if (process.env.NODE_ENV !== 'development') {
        throw e;
      }
    }

    ctx.body = {
      registered: !!user,
    };
  } catch (e) {
    ctx.throw('Internal Error', 500);
  }
});

/**
 * Get Register Token or Login with Email
 *
 * GET /api/v2/auth/code/:code
 */
auth.get('/code/:code', async ctx => {
  const { code }: { code: string } = ctx.params;
  try {
    // check code
    const emailAuth = await getRepository(EmailAuth).findOne({
      code,
    });
    if (!emailAuth) {
      ctx.status = 404;
      return;
    }

    if (emailAuth.logged) {
      ctx.body = {
        name: 'TOKEN_ALREADY_USED',
      };
      ctx.status = 403;
      return;
    }
    // check date
    const diff = new Date().getTime() - new Date(emailAuth.created_at).getTime();
    if (diff > 1000 * 60 * 60 * 24 || emailAuth.logged) {
      ctx.status = 410;
      ctx.body = {
        name: 'EXPIRED_CODE',
      };
      return;
    }
    const { email } = emailAuth;

    // check user with code
    const user = await getRepository(User).findOne({
      email,
    });

    if (!user) {
      // generate register token
      const registerToken = await generateToken(
        {
          email,
          id: emailAuth.id,
        },
        { expiresIn: '1h', subject: 'email-register' }
      );

      ctx.body = {
        email,
        register_token: registerToken,
      };
    } else {
      const profile = await getRepository(UserProfile).findOne({
        fk_user_id: user.id,
      });
      if (!profile) return;
      const tokens = await user.generateUserToken();
      setTokenCookie(ctx as any, tokens);
      emailAuth.logged = true;
      ctx.body = {
        ...user,
        profile,
        tokens: {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
        },
      };
      await getRepository(EmailAuth).save(emailAuth);
    }
  } catch (e) {
    ctx.throw('Internal Error', 500);
  }
});

/**
 * Local Email Register
 *
 * POST /api/v2/auth/register/local
 * {
 * 	 "register_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJlbWFpbCI6InZlbG9nLmlvLmFwcEBnbWFpbC5jb20iLCJpZCI6IjcxMWIyYTBkLTc3YTAtNDQxZS1hOTQzLTQ0Zjk0YjljZjE0YiIsImlhdCI6MTU0OTYzNDk2MywiZXhwIjoxNTQ5NjM4NTYzLCJpc3MiOiJ2ZWxvZy5pbyIsInN1YiI6ImVtYWlsLXJlZ2lzdGVyIn0.5OwnQRhbThR3tk8ak_CjhZfPMizkNt3pP6rUFQZjecM",
 * 	 "form": {
 *  		"display_name": "Hello",
 *  		"username": "helloworldsd",
 *  		"short_bio": ""
 *  	}
 * }
 */
auth.post('/register/local', async ctx => {
  type RequestBody = {
    register_token: string;
    form: {
      display_name: string;
      username: string;
      short_bio: string;
    };
  };

  type RegisterToken = {
    email: string;
    id: string;
    sub: string;
  };

  const schema = Joi.object().keys({
    register_token: Joi.string().required(),
    form: Joi.object()
      .keys({
        display_name: Joi.string().min(1).max(45).required(),
        username: Joi.string()
          .regex(/^[a-z0-9-_]+$/)
          .min(3)
          .max(16)
          .required(),
        short_bio: Joi.string().allow('').max(140),
      })
      .required(),
  });

  if (!validateBody(ctx, schema)) return;

  const {
    register_token,
    form: { username, short_bio, display_name },
  }: RequestBody = ctx.request.body;

  // check token
  let decoded: RegisterToken | null = null;
  try {
    decoded = await decodeToken<RegisterToken>(register_token);
    if (decoded.sub !== 'email-register') {
      ctx.status = 400;
      ctx.body = {
        name: 'INVALID_TOKEN',
      };
      return;
    }
  } catch (e) {
    ctx.body = {
      name: 'INVALID_TOKEN',
    };
    return;
  }

  // check duplicates
  const { email, id: codeId } = decoded;
  const exists = await getRepository(User)
    .createQueryBuilder()
    .where('email = :email OR username = :username', { email, username })
    .getOne();
  if (exists) {
    ctx.status = 409;
    ctx.body = {
      name: 'ALREADY_EXISTS',
      payload: email === exists.email ? 'email' : 'username',
    };
    return;
  }

  // disable code and create user with its related rows atomically, so that a failure
  // in the middle does not leave a half-created user occupying the username
  let user: User;
  let profile: UserProfile;
  try {
    const created = await getManager().transaction(async manager => {
      const emailAuth = await manager.findOne(EmailAuth, codeId);
      if (emailAuth) {
        emailAuth.logged = true;
        await manager.save(emailAuth);
      }

      const newUser = new User();
      newUser.email = email;
      newUser.is_certified = true;
      newUser.username = username;
      await manager.save(newUser);

      const newProfile = new UserProfile();
      newProfile.fk_user_id = newUser.id;
      newProfile.display_name = display_name.trim() ?? username;
      newProfile.short_bio = short_bio;
      await manager.save(newProfile);

      const velogConfig = new VelogConfig();
      velogConfig.fk_user_id = newUser.id;
      await manager.save(velogConfig);

      const userMeta = new UserMeta();
      userMeta.fk_user_id = newUser.id;
      await manager.save(userMeta);

      return { user: newUser, profile: newProfile };
    });
    user = created.user;
    profile = created.profile;
  } catch (e) {
    // unique violation: the same username/email was registered concurrently
    if ((e as any)?.code === '23505') {
      ctx.status = 409;
      ctx.body = {
        name: 'ALREADY_EXISTS',
        payload: String((e as any).detail ?? '').includes('(email)') ? 'email' : 'username',
      };
      return;
    }
    throw e;
  }

  const tokens = await user.generateUserToken();
  setTokenCookie(ctx as any, tokens);
  ctx.body = {
    ...user,
    profile,
    tokens: {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    },
  };
});

/* SOCIAL AUTH */
auth.use('/social', social.routes());

/* GENERAL */
auth.get('/check', async ctx => {
  ctx.body = { user_id: ctx.state.user_id };
});
auth.post('/logout', async ctx => {
  // clears cookies
  resetTokenCookie(ctx as any);
  ctx.status = 204;
});
auth.post('/certify', async ctx => {});

export default auth;
