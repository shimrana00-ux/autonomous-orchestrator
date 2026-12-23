-- Live PostgreSQL integration assertions. Run after migrations 001-003.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
