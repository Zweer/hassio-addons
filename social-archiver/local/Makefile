# Maintainer's self-hosted, on-demand archiver (NOT the Home Assistant addon).
# See ./README.md. Thin wrapper so you don't have to remember the one-shot flags.

# Byparr has `restart: unless-stopped`, so a plain `docker compose up` leaves it
# running after the archiver's single pass and the command hangs. These flags
# stop the whole stack as soon as the archiver exits and propagate its exit code.
COMPOSE := docker compose
RUN_FLAGS := --abort-on-container-exit --exit-code-from archiver

.DEFAULT_GOAL := run

# Source selection. `make` eats `--options`, so use variables instead:
#   make run ONLY_INSTAGRAM=1   (or ONLY_PINTEREST=1, ONLY_SHOPIFY=1)  -> just that source
#   make run NO_PINTEREST=1     (or NO_INSTAGRAM=1, NO_SHOPIFY=1)       -> all but that one
# Combine them freely (ONLY_INSTAGRAM=1 ONLY_SHOPIFY=1 runs the two); selecting
# nothing is an error. Maps to SA_SOURCES (unset = whatever `.env` says,
# default all). Equivalent to the archiver's --instagram / --pinterest /
# --shopify / --no-* flags.
ALL_SOURCES := instagram pinterest shopify
ONLY := $(strip $(if $(ONLY_INSTAGRAM),instagram) $(if $(ONLY_PINTEREST),pinterest) $(if $(ONLY_SHOPIFY),shopify))
EXCLUDED := $(strip $(if $(NO_INSTAGRAM),instagram) $(if $(NO_PINTEREST),pinterest) $(if $(NO_SHOPIFY),shopify))
PICKED := $(filter-out $(EXCLUDED),$(or $(ONLY),$(ALL_SOURCES)))
ifneq ($(ONLY)$(EXCLUDED),)
ifeq ($(PICKED),)
$(error Conflicting source variables: no source left to run)
endif
endif
EMPTY :=
SPACE := $(EMPTY) $(EMPTY)
COMMA := ,
SOURCES_ENV := $(if $(ONLY)$(EXCLUDED),SA_SOURCES=$(subst $(SPACE),$(COMMA),$(PICKED)) )

# Legacy StoryNavigation folders: `make run MIGRATE=dry-run` lists what would be
# deleted, `make run MIGRATE=delete` deletes it. Per account, only once that
# account's backlog is complete. Maps to SA_INSTAGRAM_MIGRATE.
MIGRATE_ENV := $(if $(MIGRATE),SA_INSTAGRAM_MIGRATE=$(MIGRATE) )

# Byparr: by default the shared one (SA_BYPARR_URL in .env, else the VPS).
# `make run BYPARR=local` starts the local Byparr service (compose profile
# `byparr`), waits for it to be healthy and points the archiver at it.
BYPARR_ENV := $(if $(filter local,$(BYPARR)),COMPOSE_PROFILES=byparr SA_BYPARR_URL=http://byparr:8191 )

# Time zone of the host, as an IANA name (Europe/Rome, UTC, ...): what the
# system clock really uses (timedatectl, else the /etc/localtime symlink).
# /etc/timezone is not trusted: it can disagree with /etc/localtime. Node needs
# the name (TZ), not just the zone file, to print local times.
HOST_TZ := $(shell timedatectl show -p Timezone --value 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's|.*zoneinfo/||')
TZ_ENV := $(if $(HOST_TZ),TZ=$(HOST_TZ) )

.PHONY: run build logs down

## run: rebuild archiver -> Byparr -> one archive pass -> whole stack exits
# `--build` forces a fresh archiver image from the current src/ on every run.
# Without it, `docker compose up` reuses a cached image and silently runs STALE
# code after you edit the source — so a code change wouldn't take effect until a
# manual `make build`. Always building keeps `make run` honest.
# The archiver container is also removed before every run (`rm -f`, archiver
# only — Byparr is left alone). Compose otherwise reuses the old container, and
# its single-file bind mounts (accounts.txt / queries.txt) stay pinned to the
# old inode: after an editor rewrites those files the start fails with
# "error mounting ... no such file or directory" (exit 127).
run:
	$(COMPOSE) rm -f archiver
	$(SOURCES_ENV)$(MIGRATE_ENV)$(BYPARR_ENV)$(TZ_ENV)$(COMPOSE) up --build $(RUN_FLAGS)

## build: rebuild the archiver image without running a pass
build:
	$(COMPOSE) build archiver

## logs: follow logs of the running stack
logs:
	$(COMPOSE) logs -f

## down: stop and remove the stack (containers, network), local Byparr included
down:
	COMPOSE_PROFILES=byparr $(COMPOSE) down
