<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Brand accounts

Apply `supabase/migrations/20261113_brand_collabs.sql` in the Supabase SQL editor. `SUPABASE_SERVICE_ROLE_KEY` in `.env` is what creates brand logins. Do not put that key in the mobile app.

Payments, commission and brand payouts are set up in [docs/payments.md](docs/payments.md).

Promote an admin, then sign that person in on the app:

```sql
update public.users
set role = 'admin'
where email = 'you@example.com';
```

Admin routes (bearer access token, `users.role = admin`):

- `POST /brands` — create the auth user and brand. Body: `name`, `email`, `password`, optional `description`. The temporary password is returned once.
- `POST /brands/:brandId/password` — body `{ "password": "..." }`.
- `PATCH /brands/:brandId/active` — body `{ "isActive": false }`.

A brand owner stays `role = 'user'`. Product photos and catalog edits go through Supabase as that signed-in owner. Authenticated users cannot change `users.role`.

## See it on me (outfit try-on)

Users pick a top, bottom, dress and/or outer layer from their closet or the
shop, and see the whole outfit on their own full-body photo.

1. Apply `supabase/migrations/20261221_see_it_on_me.sql`. It adds
   `users.tryon_photo_path`, the `tryon_jobs` and `tryon_cache` tables, and two
   **private** buckets: `tryon-photos` and `tryon-results`.
2. Start the worker in `tryon/` (see `tryon/README.md`). Without a GPU, run it
   with `TRYON_ENGINE=mock`.
3. Set `TRYON_WORKER_URL` (and `TRYON_WORKER_KEY` if the worker has
   `TRYON_API_KEY`) in `.env`, then start this API.

Routes (bearer access token of any signed-in user):

- `GET /tryon/photo`, `POST /tryon/photo` (multipart `file`), `DELETE /tryon/photo`
- `POST /tryon/jobs` with `{ "pieces": [{ "source": "closet" | "shop", "id": "<uuid>" }] }`
  - Optional `extras`, same shape: up to four shoes, bags or accessories shown next to the picture, not put on the person. Needs `supabase/migrations/20261228_accessories.sql`.
- `GET /tryon/jobs/:jobId` for progress and the result URL
- `GET /tryon/jobs` for the gallery of finished looks

The worker dresses one garment per call: bottom first, then top or dress, then
the outer layer. Every step is cached against the photo, the garments applied so
far and the worker's model version, so changing only the jacket costs one GPU
run. Jobs run one at a time, and a user can have one look in progress at once.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
