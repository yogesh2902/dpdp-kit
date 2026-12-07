-- A Supabase project: a profile for each auth user, then orders.
create extension if not exists "uuid-ossp" with schema extensions;

create table if not exists public.profiles (
  id uuid not null references auth.users on delete cascade,
  full_name text,
  username text unique,
  email text not null unique,
  date_of_birth date not null,
  avatar_url text,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null,

  primary key (id),
  constraint username_length check (char_length(username) >= 3)
);

alter table public.profiles enable row level security;

create policy "Public profiles are viewable by everyone." on public.profiles
  for select using (true);

create policy "Users can update their own profile; nobody else can." on public.profiles
  for update using ((select auth.uid()) = id);

-- Makes a profile on sign-up. The body is dollar-quoted, with semicolons and SQL of its own.
create or replace function public.handle_new_user()
returns trigger
set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name, avatar_url)
  values (new.id, new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'avatar_url');
  return new;
end;
$$ language plpgsql security definer;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

create table public.orders (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  shipping_address text not null,
  total numeric(10, 2) not null default 0,
  note text default 'Leave at the door; ring twice',
  created_at timestamptz not null default now()
);

/* Not a table: create table ghosts (email text); /* nested */ still a comment */
do $$
begin
  create table if not exists ghosts (email text);
end
$$;
