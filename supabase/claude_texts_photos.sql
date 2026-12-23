-- Photos texted to Jarvis. Applied to the live project as migration
-- "claude_texts_photos"; kept here as the record of it.
-- One entry per photo: state (loading, saved or failed), type, and where it is.
alter table public.claude_texts add column photos jsonb;
-- Private, and with no policies on purpose: only the function, and a link it makes
-- that stops working after a week, can open a photo.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('texted-photos', 'texted-photos', false, 20971520,
  array['image/jpeg','image/png','image/heic','image/heif','image/webp','image/gif']);
