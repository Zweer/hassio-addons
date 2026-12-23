#!/usr/bin/env bash
# shellcheck shell=bash
# ==============================================================================
# Restic Server - Home Assistant status entities over MQTT discovery.
#
# Sourced by run.sh (needs the log_* helpers of log.sh and its variables). Reads each
# user's repository locally with restic (--no-lock, so client backups are never
# blocked) and publishes one HA device "Restic <username>" per user.
#
# SECRETS: the MQTT password comes from the Supervisor and never reaches a
# command line, a log line or an MQTT message: mosquitto_pub reads it from a
# root-only config file (XDG_CONFIG_HOME). Repository passwords reach restic only
# through RESTIC_PASSWORD_FILE. State messages contain no secret at all.
# ==============================================================================

SUPERVISOR_API="${SUPERVISOR_API:-http://supervisor}"
DISCOVERY_PREFIX="${DISCOVERY_PREFIX:-homeassistant}"
STATUS_DIR="${STATUS_DIR:-/data/restic-status}"
STATUS_RUN_DIR="${STATUS_RUN_DIR:-/run/restic-status}"
TOPIC_BASE="restic-server"
AVAIL_TOPIC="${TOPIC_BASE}/status"
STATUS_ENABLED="false"

MQTT_HOST=""
MQTT_PORT=""
MQTT_SSL="false"
KEEPER_PID=""

# A topic-safe identifier for a username: [A-Za-z0-9_-] only. A short hash keeps
# usernames that differ only by '.' (e.g. a.b / a_b) apart.
user_slug() {
    local u="$1" s
    s="$(printf '%s' "${u}" | tr -c 'A-Za-z0-9_-' '_')"
    if [ "${s}" != "${u}" ]; then
        s="${s}_$(printf '%s' "${u}" | sha1sum | cut -c1-6)"
    fi
    printf '%s' "${s}"
}

# --- MQTT credentials (Supervisor API) -----------------------------------------
# Returns 0 when the service answered; fills MQTT_* and the mosquitto_pub config.
mqtt_load() {
    local resp
    [ -n "${SUPERVISOR_TOKEN:-}" ] || return 1
    # The token goes through curl's config on stdin, not on the command line.
    resp="$(printf 'header = "Authorization: Bearer %s"\n' "${SUPERVISOR_TOKEN}" \
        | curl -fsS --max-time 10 -K - "${SUPERVISOR_API}/services/mqtt" 2>/dev/null)" || return 1
    printf '%s' "${resp}" | jq -e '.data.host' >/dev/null 2>&1 || return 1

    MQTT_HOST="$(printf '%s' "${resp}" | jq -r '.data.host')"
    MQTT_PORT="$(printf '%s' "${resp}" | jq -r '.data.port // 1883')"
    MQTT_SSL="$(printf '%s' "${resp}" | jq -r '.data.ssl // false')"

    mkdir -p "${STATUS_RUN_DIR}/xdg"
    chmod 700 "${STATUS_RUN_DIR}" "${STATUS_RUN_DIR}/xdg"
    # mosquitto_pub options file: one "-x value" per line.
    printf '%s' "${resp}" | jq -r '
        .data
        | (if (.username // "") != "" then "-u \(.username)" else empty end),
          (if (.password // "") != "" then "-P \(.password)" else empty end)
    ' > "${STATUS_RUN_DIR}/xdg/mosquitto_pub"
    chmod 600 "${STATUS_RUN_DIR}/xdg/mosquitto_pub"
    return 0
}

mqtt_args() {
    MQTT_ARGS=(-h "${MQTT_HOST}" -p "${MQTT_PORT}" -i "restic-server-$1-$$" -q 1)
    if [ "${MQTT_SSL}" = "true" ]; then
        MQTT_ARGS+=(--capath /etc/ssl/certs)
    fi
}

# mqtt_pub <topic> <payload|-> : retained publish; "-" clears the topic.
mqtt_pub() {
    local topic="$1" payload="$2"
    mqtt_args pub
    if [ "${payload}" = "-" ]; then
        XDG_CONFIG_HOME="${STATUS_RUN_DIR}/xdg" timeout 20 mosquitto_pub "${MQTT_ARGS[@]}" -t "${topic}" -r -n 2>/dev/null
    else
        printf '%s' "${payload}" \
            | XDG_CONFIG_HOME="${STATUS_RUN_DIR}/xdg" timeout 20 mosquitto_pub "${MQTT_ARGS[@]}" -t "${topic}" -r -s 2>/dev/null
    fi
}

# --- Availability (last will) --------------------------------------------------
# A long-lived connection publishes "online" and, if the addon dies or the
# connection drops, the broker publishes the retained "offline" will.
keeper_alive() { [ -n "${KEEPER_PID}" ] && kill -0 "${KEEPER_PID}" 2>/dev/null; }

keeper_ensure() {
    keeper_alive && return 0
    local fifo="${STATUS_RUN_DIR}/avail.fifo"
    exec 8>&- 2>/dev/null || true
    rm -f "${fifo}"
    mkfifo "${fifo}"
    mqtt_args keeper
    XDG_CONFIG_HOME="${STATUS_RUN_DIR}/xdg" mosquitto_pub "${MQTT_ARGS[@]}" -l -r -t "${AVAIL_TOPIC}" \
        --will-topic "${AVAIL_TOPIC}" --will-payload offline --will-retain --will-qos 1 \
        < "${fifo}" >/dev/null 2>&1 &
    KEEPER_PID=$!
    exec 8>"${fifo}"
    printf 'online\n' >&8
    sleep 1
    keeper_alive
}

# --- Per-user results of the scheduled jobs ------------------------------------
# record_result <user> <prune|check> <rc>
record_result() {
    local user="$1" kind="$2" rc="$3" res="ok"
    [ "${rc}" -eq 0 ] || res="error"
    mkdir -p "${STATUS_DIR}"
    printf '%s %s\n' "${res}" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "${STATUS_DIR}/${user}.${kind}"
}

# --- State of one user ---------------------------------------------------------
# Prints the retained state JSON for <user> on stdout.
build_state() {
    local user="$1" repo="${DATA_DIR}/${1}"
    local kind="ok" err="" snaps="[]" size="null" errf kb
    local prune_res="" prune_time="" check_res="" check_time=""
    local pf="${STATUS_DIR}/${user}.prune" cf="${STATUS_DIR}/${user}.check"
    [ -f "${pf}" ] && read -r prune_res prune_time < "${pf}" || true
    [ -f "${cf}" ] && read -r check_res check_time < "${cf}" || true

    if [ ! -f "${repo}/config" ]; then
        kind="no_repository"
    else
        errf="$(mktemp)"
        if snaps="$(RESTIC_PASSWORD_FILE="${REPO_PW_DIR}/${user}" timeout 300 \
                restic --no-lock --no-cache -r "${repo}" snapshots --json 2>"${errf}")" \
            && printf '%s' "${snaps}" | jq -e 'type == "array" or . == null' >/dev/null 2>&1; then
            kb="$(du -sk "${repo}" 2>/dev/null | cut -f1)"
            [ -n "${kb}" ] && size=$((kb * 1024))
        else
            kind="error"
            snaps="[]"
            # restic --json reports errors as a JSON line on stderr.
            err="$(tail -n 1 "${errf}" | { jq -r '.message // empty' 2>/dev/null || true; } | cut -c1-200)"
            [ -n "${err}" ] || err="$(tail -n 1 "${errf}" | cut -c1-200)"
            [ -n "${err}" ] || err="restic could not read the repository"
        fi
        rm -f "${errf}"
    fi

    jq -n -c \
        --arg kind "${kind}" --arg err "${err}" \
        --argjson snaps "${snaps:-[]}" --argjson size "${size}" \
        --argjson stale_s "$((STALE_HOURS * 3600))" --argjson stale_h "${STALE_HOURS}" \
        --arg pr "${prune_res}" --arg pt "${prune_time}" \
        --arg cr "${check_res}" --arg ct "${check_time}" '
        def epoch:
            capture("^(?<b>[0-9T:-]+)(?:\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
            | ((.b + "Z" | fromdateiso8601)
               - (if .z == "Z" then 0
                  else ((if .z[0:1] == "-" then -1 else 1 end)
                        * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60))
                  end));
        def nul: if . == "" then null else . end;
        ($snaps // []) as $s
        | ($s | map(. + {epoch: (.time | epoch)}) | sort_by(.epoch) | last) as $l
        | (if $kind != "ok" then null
           elif $l == null then true
           else (now - $l.epoch) > $stale_s end) as $stale
        | {
            status: (if $kind != "ok" then $kind elif $stale then "stale" else "backed_up" end),
            error: ($err | nul),
            last_snapshot: (if $l then ($l.epoch | todateiso8601) else null end),
            snapshots: (if $kind == "ok" then ($s | length) else null end),
            size_bytes: $size,
            host: ($l.hostname // null),
            tags: (if $l then ($l.tags // []) else null end),
            stale: $stale,
            stale_hours: $stale_h,
            last_prune: ($pr | nul),
            last_prune_time: ($pt | nul),
            last_check: ($cr | nul),
            last_check_time: ($ct | nul),
            updated: (now | todateiso8601)
          }'
}

# --- Discovery configs ---------------------------------------------------------
# Prints one JSON object { "<component>/<key>": <config>, ... } for a user.
build_configs() {
    local user="$1" slug="$2"
    jq -n -c --arg user "${user}" --arg slug "${slug}" --arg base "${TOPIC_BASE}" '
        ($base + "/" + $slug + "/state") as $st
        | {
            identifiers: ["restic_server_" + $slug],
            name: ("Restic " + $user),
            manufacturer: "restic",
            model: "Restic Server"
          } as $dev
        | def common($key): {
            unique_id: ("restic_server_" + $slug + "_" + $key),
            has_entity_name: true,
            device: $dev,
            state_topic: $st,
            availability_topic: ($base + "/status"),
            payload_available: "online",
            payload_not_available: "offline"
          };
        {
          "sensor/status": (common("status") + {
            name: "Backup status",
            icon: "mdi:backup-restore",
            device_class: "enum",
            options: ["backed_up", "stale", "error", "no_repository"],
            value_template: "{{ value_json.status }}",
            json_attributes_topic: $st
          }),
          "sensor/last_snapshot": (common("last_snapshot") + {
            name: "Last snapshot",
            device_class: "timestamp",
            value_template: "{{ value_json.last_snapshot }}",
            json_attributes_topic: $st,
            json_attributes_template: "{{ {\"host\": value_json.host, \"tags\": value_json.tags} | tojson }}"
          }),
          "sensor/snapshots": (common("snapshots") + {
            name: "Snapshots",
            icon: "mdi:counter",
            state_class: "measurement",
            value_template: "{{ value_json.snapshots }}"
          }),
          "sensor/size": (common("size") + {
            name: "Repository size",
            device_class: "data_size",
            unit_of_measurement: "B",
            suggested_unit_of_measurement: "GB",
            state_class: "measurement",
            value_template: "{{ value_json.size_bytes }}"
          }),
          "sensor/last_prune": (common("last_prune") + {
            name: "Last prune",
            icon: "mdi:broom",
            device_class: "enum",
            options: ["ok", "error"],
            value_template: "{{ value_json.last_prune }}",
            json_attributes_topic: $st,
            json_attributes_template: "{{ {\"time\": value_json.last_prune_time} | tojson }}"
          }),
          "sensor/last_check": (common("last_check") + {
            name: "Last check",
            icon: "mdi:shield-check",
            device_class: "enum",
            options: ["ok", "error"],
            value_template: "{{ value_json.last_check }}",
            json_attributes_topic: $st,
            json_attributes_template: "{{ {\"time\": value_json.last_check_time} | tojson }}"
          }),
          "binary_sensor/stale": (common("stale") + {
            name: "Backup stale",
            device_class: "problem",
            payload_on: "ON",
            payload_off: "OFF",
            value_template: "{% if value_json.stale == true %}ON{% elif value_json.stale == false %}OFF{% else %}None{% endif %}"
          })
        }'
}

# --- Publishing ----------------------------------------------------------------
publish_user() {
    local user="$1" slug state configs key topic rc=0
    slug="$(user_slug "${user}")"
    # Registered first: a broker hiccup must not make the device look removed.
    printf '%s\n' "${slug}" >> "${STATUS_DIR}/published.new"
    state="$(build_state "${user}")"
    configs="$(build_configs "${user}" "${slug}")"
    while IFS= read -r key; do
        topic="${DISCOVERY_PREFIX}/${key%%/*}/restic_server_${slug}/${key#*/}/config"
        mqtt_pub "${topic}" "$(printf '%s' "${configs}" | jq -c --arg k "${key}" '.[$k]')" || rc=1
    done < <(printf '%s' "${configs}" | jq -r 'keys[]')
    mqtt_pub "${TOPIC_BASE}/${slug}/state" "${state}" || rc=1
    if [ "${rc}" -ne 0 ]; then
        log_warn "[${user}] status: could not publish to the MQTT broker (${MQTT_HOST}:${MQTT_PORT})."
        return 1
    fi
    log_info "[${user}] status: $(printf '%s' "${state}" | jq -r '"\(.status), \(.snapshots // 0) snapshot(s), last \(.last_snapshot // "never")"')"
}

# Removes the device of a user that is no longer published.
clear_user() {
    local slug="$1" key
    while IFS= read -r key; do
        mqtt_pub "${DISCOVERY_PREFIX}/${key%%/*}/restic_server_${slug}/${key#*/}/config" - || true
    done < <(build_configs "x" "${slug}" | jq -r 'keys[]')
    mqtt_pub "${TOPIC_BASE}/${slug}/state" - || true
    log_info "Status: removed the Home Assistant device of '${slug}' (no longer in 'users' or without a repository password)."
}

# One publishing pass over every user (serialised: the scheduler and the
# periodic loop may overlap). Does not manage the availability connection.
status_publish() {
    [ "${STATUS_ENABLED}" = "true" ] || return 0
    mkdir -p "${STATUS_DIR}"
    (
        flock 9
        if ! mqtt_load; then
            log_warn "Status: the MQTT service is not answering; skipping this update."
            exit 0
        fi
        : > "${STATUS_DIR}/published.new"
        local user slug
        for user in "${READ_USERS[@]}"; do
            publish_user "${user}" || true
        done
        # Users published before and not now are removed from HA.
        if [ -f "${STATUS_DIR}/published" ]; then
            while IFS= read -r slug; do
                [ -n "${slug}" ] || continue
                if ! grep -qxF "${slug}" "${STATUS_DIR}/published.new"; then
                    clear_user "${slug}"
                    continue
                fi
            done < "${STATUS_DIR}/published"
        fi
        sort -u "${STATUS_DIR}/published.new" > "${STATUS_DIR}/published"
        rm -f "${STATUS_DIR}/published.new"
    ) 9>"${STATUS_DIR}/lock"
}

status_loop() {
    log_info "Status: publishing to Home Assistant (MQTT) every ${STATUS_INTERVAL} minute(s) for: ${READ_USERS[*]}; stale after ${STALE_HOURS} h."
    while true; do
        if mqtt_load && keeper_ensure; then
            status_publish
        else
            log_warn "Status: MQTT broker not reachable; retrying in ${STATUS_INTERVAL} minute(s)."
        fi
        sleep $((STATUS_INTERVAL * 60))
    done
}

# Called once from run.sh after the options are validated.
status_init() {
    if [ "${#READ_USERS[@]}" -eq 0 ]; then
        log_info "Status: no user has a 'repository_password', so no Home Assistant status entities are published."
        return 0
    fi
    if ! mqtt_load; then
        log_info "Status: the Supervisor MQTT service is not available (install and start an MQTT broker, e.g. the Mosquitto broker app, then restart this app). Running without Home Assistant status entities."
        return 0
    fi
    STATUS_ENABLED="true"
    log_info "Status: MQTT service found at ${MQTT_HOST}:${MQTT_PORT}."
}

# Marks every device offline on a clean stop; a crash is covered by the last will.
status_offline() {
    [ "${STATUS_ENABLED}" = "true" ] || return 0
    mqtt_pub "${AVAIL_TOPIC}" offline || true
}
