# Maintainer's self-hosted, on-demand archiver (NOT the Home Assistant addon).
# See ./README.md. Thin wrapper so you don't have to remember the one-shot flags.

# Byparr has `restart: unless-stopped`, so a plain `docker compose up` leaves it
# running after the archiver's single pass and the command hangs. These flags
# stop the whole stack as soon as the archiver exits and propagate its exit code.
COMPOSE := docker compose
RUN_FLAGS := --abort-on-container-exit --exit-code-from archiver

.DEFAULT_GOAL := run

# Source selection. `make` eats `--options`, so use variables instead:
#   make run NO_PINTEREST=1     (or ONLY_INSTAGRAM=1)  -> Instagram only
#   make run NO_INSTAGRAM=1     (or ONLY_PINTEREST=1)  -> Pinterest only
# Both selecting at once is an error. Maps to SA_SOURCES (unset = whatever
# `.env` says, default all). Equivalent to the archiver's --instagram /
# --pinterest / --no-* flags.
PICK_INSTAGRAM := $(or $(ONLY_INSTAGRAM),$(NO_PINTEREST))
PICK_PINTEREST := $(or $(ONLY_PINTEREST),$(NO_INSTAGRAM))
ifneq ($(and $(PICK_INSTAGRAM),$(PICK_PINTEREST)),)
$(error Conflicting source variables: both sources are excluded/selected away)
endif
SOURCES_ENV := $(if $(PICK_INSTAGRAM),SA_SOURCES=instagram )$(if $(PICK_PINTEREST),SA_SOURCES=pinterest )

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
