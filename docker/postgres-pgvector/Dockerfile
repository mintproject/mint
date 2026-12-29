FROM postgis/postgis:16-3.5

# The base image runs Debian bullseye. apt.postgresql.org no longer serves
# bullseye-pgdg (404), so read the PGDG packages from the archive mirror.
RUN sed -i 's#http://apt.postgresql.org/pub/repos/apt#http://apt-archive.postgresql.org/pub/repos/apt#' /etc/apt/sources.list.d/pgdg.list \
    && apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends postgresql-16-pgvector \
    && rm -rf /var/lib/apt/lists/*
