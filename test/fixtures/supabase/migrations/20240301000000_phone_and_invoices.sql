-- Added later, as Supabase migrations usually are.
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists email text; -- already there, so this changes nothing

alter table if exists public.orders
  add column if not exists gst_invoice_no text,
  add column coupon_code text;

-- Orders are kept for GST, so deleting a profile must not delete them.
alter table public.orders drop constraint orders_user_id_fkey;
alter table public.orders
  add constraint orders_user_id_fkey foreign key (user_id) references public.profiles (id) on delete restrict;
