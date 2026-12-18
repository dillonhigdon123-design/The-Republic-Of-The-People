# The Republic of the People

A Vite + Supabase group-chat website with email/password accounts, live chat rooms, profanity masking, message reports, and a three-Leader / one-Administrator government desk.

## Current setup

The Supabase project URL and publishable key are stored in `public/config.js`. These are browser-safe values; never put a Supabase secret or `service_role` key in frontend code. The database schema is in `supabase/schema.sql` and has already been applied to the connected project for this build.

## Run the website

1. Install Node.js if it is not already installed.
2. In this project folder, run `npm install`.
3. Run `npm run dev` and open the local URL Vite prints.
4. For a production build, run `npm run build`. Upload the generated `dist` folder to a static host such as Cloudflare Pages.

## First-time account and government setup

1. Create the first four accounts from the website: the three Leaders and the Administrator.
2. In Supabase Dashboard → Authentication → Users, copy each account's user ID.
3. In Supabase Dashboard → SQL Editor, promote the three Leader accounts and one Administrator account with the SQL below, replacing the example UUIDs with the correct IDs:

```sql
update public.profiles set role = 'leader' where id in ('LEADER_UUID_1','LEADER_UUID_2','LEADER_UUID_3');
update public.profiles set role = 'admin' where id = 'ADMIN_UUID';
```

The database prevents more than three Leaders or more than one Administrator. Do not promote people you do not trust. The browser cannot edit roles.

## Government rules

- Leaders are equal; all three distinct Leader accounts must vote yes for a decision.
- A member ban is a Leader decision and does not need Administrator approval.
- The Administrator may veto an approved decision.
- After a veto, the three Leaders must cast a fresh unanimous vote to override it.
- A ban is enforced by the database when approved or overridden.

## Safety and limitations

- Profanity masking is a display filter, not a full safety system. A member can reveal the original text on their own screen.
- Members can report messages. Leaders can review open reports in the Government Desk.
- This version does not provide private messaging, file uploads, automated threat detection, or an appeals workflow.
- Test with separate member, Leader, and Administrator accounts before inviting the group. Run Supabase security advisors before treating it as production-ready.

## Free-tier note

Supabase and hosting providers have free tiers with limits. Free does not mean unlimited or guaranteed permanent availability.
