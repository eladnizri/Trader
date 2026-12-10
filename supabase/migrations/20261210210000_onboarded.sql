-- The first-steps dialog is offered once per account, after sign-up. The app
-- marks an account by setting user_metadata.onboarded when the dialog is
-- finished or skipped. Accounts made before the dialog existed are marked
-- here, so it is not shown to people already using the app.
update auth.users
   set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || '{"onboarded": true}'::jsonb
 where not coalesce((raw_user_meta_data ->> 'onboarded')::boolean, false);
