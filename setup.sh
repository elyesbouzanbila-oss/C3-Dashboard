#!/usr/bin/env bash
# ── setup.sh ───────────────────────────────────────────────────────
# One-command setup, the easy way (like Argo CD's one-liner, but with
# no extra tool to install).
#
#   bash setup.sh                  # deploy into your current cluster
#   bash setup.sh --build          # build images first (kind/minikube)
#   bash setup.sh --demo           # try it in Docker, no cluster needed
#   bash setup.sh my.domain.com    # use this hostname in the TLS cert
#   bash setup.sh --user ops=secret123:admin   # create a login account
#   bash setup.sh --remove-user ops            # remove a login account
#
# What it does for you:
#   1. Checks kubectl can reach a cluster (fails with a clear message)
#   2. Creates the namespace
#   3. Creates every secret with a fresh random value — only if the
#      secret is missing, so re-running never resets your passwords
#   4. Creates the TLS certificate (cert-manager if present, else a
#      self-signed one)
#   5. Applies all Kubernetes manifests and waits for the pods
#   6. Prints the web address and the super-user password
#
# Optional environment variables:
#   AI_API_KEY=my-key          enable the AI assistant (Groq by default)
#   SUPER_USER_PASSWORD=...    use your own super-user password
#   IMAGE_PREFIX=ghcr.io/me/   pull images from a registry instead of local
#   NAMESPACE=k8s-dashboard    namespace to use (default: k8s-dashboard)
# ──────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAMESPACE="${NAMESPACE:-k8s-dashboard}"
HOSTNAME_ARG=""
BUILD_IMAGES=0
DEMO_MODE=0
DRY_RUN=0
USER_SPECS=()
REMOVE_USERS=()

usage() {
    echo "Usage: bash setup.sh [hostname] [--build] [--demo] [--dry-run]"
    echo "  (no flags)   deploy into the cluster kubectl points at"
    echo "  --build      build the two images and load them (kind/minikube)"
    echo "  --demo       run locally with Docker Compose, no cluster needed"
    echo "  --dry-run    print what would happen, change nothing"
    echo "  --user NAME=PASSWORD[:admin|viewer]  create a login account (repeatable, default viewer)"
    echo "  --remove-user NAME                  remove a login account (repeatable)"
}

die() { echo "✘ $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
    arg="$1"
    case "$arg" in
        --build)   BUILD_IMAGES=1 ;;
        --demo)    DEMO_MODE=1 ;;
        --dry-run) DRY_RUN=1 ;;
        --user)
            [ $# -ge 2 ] || die "--user needs a value: NAME=PASSWORD[:admin|viewer]"
            USER_SPECS+=("$2"); shift ;;
        --user=*) USER_SPECS+=("${arg#--user=}") ;;
        --remove-user)
            [ $# -ge 2 ] || die "--remove-user needs a username"
            REMOVE_USERS+=("$2"); shift ;;
        --remove-user=*) REMOVE_USERS+=("${arg#--remove-user=}") ;;
        -h|--help) usage; exit 0 ;;
        -*) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
        *)  HOSTNAME_ARG="$arg" ;;
    esac
    shift
done
HOSTNAME="${HOSTNAME_ARG:-${HOSTNAME:-dashboard.local}}"
export NAMESPACE

gen_password() {
    # 48 hex chars: strong, and safe in URLs and --from-literal values.
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex 24
    else
        od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
    fi
}

# ── User specs: NAME=PASSWORD[:admin|viewer] ─────────────────────
USER_NAMES=()
USER_PASSWORDS=()
USER_ROLES=()
validate_users() {
    local spec name pw role un
    if [ "${#USER_SPECS[@]}" -gt 0 ]; then
        for spec in "${USER_SPECS[@]}"; do
            case "$spec" in
                *=*) ;;
                *) die "Invalid --user '${spec}'. Use NAME=PASSWORD[:admin|viewer]" ;;
            esac
            name="${spec%%=*}"
            pw="${spec#*=}"
            role="viewer"
            case "$pw" in
                *:admin)  role="admin";  pw="${pw%:admin}" ;;
                *:viewer) role="viewer"; pw="${pw%:viewer}" ;;
            esac
            [[ "$name" =~ ^[a-z][a-z0-9_-]{1,31}$ ]] || die "Invalid username '${name}'. Use 2-32 lowercase letters, digits, '-' or '_', starting with a letter."
            [ "$name" != "super-user" ] || die "'super-user' is the built-in account."
            [ "${#pw}" -ge 6 ] || die "Password for user '${name}' must have at least 6 characters."
            USER_NAMES+=("$name")
            USER_PASSWORDS+=("$pw")
            USER_ROLES+=("$role")
        done
    fi
    if [ "${#REMOVE_USERS[@]}" -gt 0 ]; then
        for un in "${REMOVE_USERS[@]}"; do
            un="$(echo "$un" | tr '[:upper:]' '[:lower:]')"
            [ "$un" != "super-user" ] || die "'super-user' is the built-in account and cannot be removed."
            [[ "$un" =~ ^[a-z][a-z0-9_-]{1,31}$ ]] || die "Invalid username to remove: '${un}'."
        done
    fi
}
validate_users

apply_users_demo() {
    local i
    if [ "${#REMOVE_USERS[@]}" -gt 0 ]; then
        for i in "${!REMOVE_USERS[@]}"; do
            (cd "$SCRIPT_DIR" && docker compose exec -T dashboard-backend python manage_users.py remove "${REMOVE_USERS[$i]}") \
                || echo "   ⚠ Could not remove user '${REMOVE_USERS[$i]}'."
        done
    fi
    if [ "${#USER_NAMES[@]}" -gt 0 ]; then
        for i in "${!USER_NAMES[@]}"; do
            (cd "$SCRIPT_DIR" && docker compose exec -T dashboard-backend python manage_users.py add "${USER_NAMES[$i]}" "${USER_PASSWORDS[$i]}" --role "${USER_ROLES[$i]}") \
                || echo "   ⚠ Could not create user '${USER_NAMES[$i]}'."
        done
    fi
}

apply_users_cluster() {
    local i
    if [ "${#REMOVE_USERS[@]}" -gt 0 ]; then
        for i in "${!REMOVE_USERS[@]}"; do
            kubectl exec -n "$NAMESPACE" deploy/dashboard-backend -- python manage_users.py remove "${REMOVE_USERS[$i]}" \
                || echo "   ⚠ Could not remove user '${REMOVE_USERS[$i]}'."
        done
    fi
    if [ "${#USER_NAMES[@]}" -gt 0 ]; then
        for i in "${!USER_NAMES[@]}"; do
            kubectl exec -n "$NAMESPACE" deploy/dashboard-backend -- python manage_users.py add "${USER_NAMES[$i]}" "${USER_PASSWORDS[$i]}" --role "${USER_ROLES[$i]}" \
                || echo "   ⚠ Could not create user '${USER_NAMES[$i]}'."
        done
    fi
}

# ── Demo mode: Docker Compose on your machine, no cluster ─────────
if [ "$DEMO_MODE" -eq 1 ]; then
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  C3 Dashboard — local demo (Docker Compose)"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    command -v docker >/dev/null 2>&1 || die "Docker is not installed or not in PATH."
    docker compose version >/dev/null 2>&1 || die "Docker Compose is not available (try: docker compose version)."

    ENV_FILE="${SCRIPT_DIR}/.env"
    SUPER_PW=""
    if [ ! -f "$ENV_FILE" ]; then
        echo "→ No .env found — creating one with fresh random secrets..."
        SUPER_PW="$(gen_password)"
        cat > "$ENV_FILE" <<EOF
# Generated by setup.sh on $(date '+%Y-%m-%d %H:%M') — keep this file secret.
API_KEY=$(gen_password)
REDIS_PASSWORD=$(gen_password)
SUPER_USER_PASSWORD=${SUPER_PW}
FRONTEND_URL=http://localhost:5173
K8S_MODE=mock
EOF
        echo "   ✔ .env created."
    else
        echo "   ✔ .env already exists — keeping your values."
    fi

    echo "→ Building and starting (this can take a few minutes)..."
    # Demo only: mock data unless the user set K8S_MODE themselves.
    export K8S_MODE="${K8S_MODE:-mock}"
    (cd "$SCRIPT_DIR" && docker compose up --build -d)

    if [ "${#REMOVE_USERS[@]}" -gt 0 ] || [ "${#USER_NAMES[@]}" -gt 0 ]; then
        echo "→ Applying account changes..."
        apply_users_demo
    fi

    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  Ready!"
    echo "  Open:  https://localhost"
    echo "         http://localhost:5173"
    if [ -n "$SUPER_PW" ]; then
        echo "  Super-user password (new, save it now): ${SUPER_PW}"
    fi
    echo "  Stop:  docker compose down"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    exit 0
fi

# ── Cluster mode ───────────────────────────────────────────────────
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  C3 Dashboard setup"
echo "  Namespace : ${NAMESPACE}"
echo "  Hostname  : ${HOSTNAME}"
echo "  Context   : $(kubectl config current-context 2>/dev/null || echo '(none)')${DRY_RUN:+ [dry-run]}"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# [1/6] Tools and cluster reachable?
echo ""
echo "→ [1/6] Checking tools and cluster..."
command -v kubectl >/dev/null 2>&1 || die "kubectl is not installed. Install it, then run this again: https://kubernetes.io/docs/tasks/tools/"
if [ "$DRY_RUN" -eq 0 ]; then
    kubectl cluster-info >/dev/null 2>&1 || die "kubectl cannot reach a cluster. Pick one with 'kubectl config use-context <name>', or try the no-cluster demo: bash setup.sh --demo"
fi
echo "   ✔ kubectl and cluster are ready."

# [2/6] Namespace
echo ""
echo "→ [2/6] Creating namespace '${NAMESPACE}'..."
if [ "$DRY_RUN" -eq 1 ]; then
    echo "   [dry-run] kubectl apply -f k8s/base/namespace.yaml"
else
    kubectl apply -f "${SCRIPT_DIR}/k8s/base/namespace.yaml" >/dev/null
    echo "   ✔ Namespace ready."
fi

# [3/6] Secrets — created only when missing, never overwritten.
echo ""
echo "→ [3/6] Creating secrets (existing ones are kept)..."
NEW_SUPER_PASSWORD=""

ensure_secret() { # ensure_secret <name> <key=value> [key=value...]
    local name="$1"; shift
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "   [dry-run] would create secret '${name}' (if missing)"
        return 0
    fi
    if kubectl get secret "$name" -n "$NAMESPACE" >/dev/null 2>&1; then
        echo "   ✔ secret '${name}' exists — keeping it"
        return 0
    fi
    local args=()
    local pair
    for pair in "$@"; do args+=("--from-literal=$pair"); done
    kubectl create secret generic "$name" -n "$NAMESPACE" "${args[@]}" \
        --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    echo "   ✔ secret '${name}' created"
}

ensure_secret dashboard-api-key "api-key=$(gen_password)"
ensure_secret dashboard-redis-password "redis-password=$(gen_password)"

if [ "$DRY_RUN" -eq 0 ] && kubectl get secret dashboard-super-user -n "$NAMESPACE" >/dev/null 2>&1; then
    echo "   ✔ secret 'dashboard-super-user' exists — keeping it"
else
    NEW_SUPER_PASSWORD="${SUPER_USER_PASSWORD:-$(gen_password)}"
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "   [dry-run] would create secret 'dashboard-super-user' (if missing)"
    else
        kubectl create secret generic dashboard-super-user -n "$NAMESPACE" \
            --from-literal="password=${NEW_SUPER_PASSWORD}" \
            --from-literal="falco-webhook-secret=$(gen_password)" \
            --dry-run=client -o yaml | kubectl apply -f - >/dev/null
        echo "   ✔ secret 'dashboard-super-user' created"
    fi
fi

# AI key is optional: no key = AI assistant stays off, nothing breaks.
AI_KEY="${AI_API_KEY:-${GROQ_API_KEY:-}}"
if [ -n "$AI_KEY" ]; then
    ensure_secret groq-api-key "api-key=${AI_KEY}"
else
    echo "   ℹ No AI_API_KEY set — AI assistant stays off."
    echo "     To enable it later: AI_API_KEY=<key> bash setup.sh"
fi

# [4/6] TLS certificate for the frontend
echo ""
echo "→ [4/6] Setting up the TLS certificate..."
if [ "$DRY_RUN" -eq 1 ]; then
    echo "   [dry-run] would make sure secret 'dashboard-tls' exists"
elif kubectl get secret dashboard-tls -n "$NAMESPACE" >/dev/null 2>&1; then
    echo "   ✔ TLS certificate already exists — keeping it"
elif kubectl api-resources 2>/dev/null | grep -q "cert-manager.io"; then
    echo "   ✔ cert-manager found — asking it for a certificate..."
    TMP_CERT="$(mktemp)"
    sed "s/dashboard\.local/${HOSTNAME}/g" "${SCRIPT_DIR}/k8s/cert-issuer.yaml" > "$TMP_CERT"
    kubectl apply -f "$TMP_CERT" >/dev/null
    rm -f "$TMP_CERT"
    kubectl wait certificate/dashboard-tls -n "$NAMESPACE" --for=condition=Ready --timeout=90s 2>/dev/null \
        && echo "   ✔ Certificate ready." \
        || echo "   ⚠ Certificate not ready yet — check: kubectl describe certificate/dashboard-tls -n ${NAMESPACE}"
else
    echo "   ℹ No cert-manager — making a self-signed certificate (fine for local/internal use)."
    bash "${SCRIPT_DIR}/k8s/gen-tls-secret.sh" "${HOSTNAME}" >/dev/null
    echo "   ✔ Self-signed certificate created."
fi

# [5/6] Images (only when --build is given)
echo ""
echo "→ [5/6] Images..."
if [ "$BUILD_IMAGES" -eq 1 ]; then
    command -v docker >/dev/null 2>&1 || die "--build needs Docker, but docker was not found."
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "   [dry-run] would docker build backend and frontend, then load them into the cluster"
    else
        docker build -t dashboard-backend:latest "${SCRIPT_DIR}/backend"
        docker build -t dashboard-frontend:latest "${SCRIPT_DIR}/frontend"
        CONTEXT="$(kubectl config current-context 2>/dev/null || true)"
        case "$CONTEXT" in
            kind-*)
                kind load docker-image dashboard-backend:latest dashboard-frontend:latest
                ;;
            minikube*)
                minikube image load dashboard-backend:latest
                minikube image load dashboard-frontend:latest
                ;;
            *)
                echo "   ⚠ Context '${CONTEXT}' is not kind/minikube — load the images yourself,"
                echo "     or push them to a registry and re-run with IMAGE_PREFIX=<registry>/ ."
                ;;
        esac
        echo "   ✔ Images built."
    fi
elif [ -n "${IMAGE_PREFIX:-}" ]; then
    echo "   ✔ Using registry prefix: ${IMAGE_PREFIX}"
else
    echo "   ℹ Using local images dashboard-backend:latest / dashboard-frontend:latest."
    echo "     (For kind/minikube, load them first — or re-run with --build.)"
fi

# [6/6] Apply everything and wait for the pods
echo ""
echo "→ [6/6] Deploying to the cluster..."
APPLY_DIR="${SCRIPT_DIR}/k8s/base"
TMP_OVERLAY=""
if [ -n "${IMAGE_PREFIX:-}" ]; then
    TMP_OVERLAY="$(mktemp -d)"
    cat > "${TMP_OVERLAY}/kustomization.yaml" <<EOF
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ${SCRIPT_DIR}/k8s/base
images:
  - name: dashboard-backend:latest
    newName: ${IMAGE_PREFIX}dashboard-backend
    newTag: latest
  - name: dashboard-frontend:latest
    newName: ${IMAGE_PREFIX}dashboard-frontend
    newTag: latest
EOF
    APPLY_DIR="$TMP_OVERLAY"
fi

if [ "$DRY_RUN" -eq 1 ]; then
    echo "   [dry-run] kubectl apply -k ${APPLY_DIR}"
    kubectl kustomize "$APPLY_DIR" >/dev/null && echo "   ✔ Manifests render cleanly (secrets are created by this script, not by kustomize)."
else
    kubectl apply -k "$APPLY_DIR"
    for dep in dashboard-frontend dashboard-backend dashboard-redis; do
        echo "   → Waiting for ${dep}..."
        if kubectl rollout status "deployment/${dep}" -n "$NAMESPACE" --timeout=180s; then
            echo "   ✔ ${dep} is ready."
        else
            echo "   ✘ ${dep} did not start. Debug with:"
            echo "       kubectl logs -n ${NAMESPACE} deploy/${dep}"
            echo "       kubectl describe pod -n ${NAMESPACE} -l app=${dep}"
            [ -n "$TMP_OVERLAY" ] && rm -rf "$TMP_OVERLAY"
            exit 1
        fi
    done
fi
[ -n "$TMP_OVERLAY" ] && rm -rf "$TMP_OVERLAY"

# ── Login accounts (create / remove) ───────────────────────────────
if [ "${#REMOVE_USERS[@]}" -gt 0 ] || [ "${#USER_NAMES[@]}" -gt 0 ]; then
    echo ""
    echo "→ Applying account changes..."
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "   [dry-run] would add/remove login accounts in the backend pod"
    else
        apply_users_cluster
    fi
fi

# ── Done: print how to open it ─────────────────────────────────────
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Setup complete!"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [ "$DRY_RUN" -eq 1 ]; then
    echo "  (dry-run — nothing was changed)"
    exit 0
fi

NODE_PORT="$(kubectl get svc dashboard-frontend -n "$NAMESPACE" -o jsonpath='{.spec.ports[0].nodePort}' 2>/dev/null || echo '?')"
NODE_IP="$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="ExternalIP")].address}' 2>/dev/null || true)"
[ -z "$NODE_IP" ] && NODE_IP="$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null || echo '<node-ip>')"

echo "  Open the dashboard:"
echo "    https://${NODE_IP}:${NODE_PORT}        (browser will warn about the certificate — that is expected)"
echo "  ...or, on your own machine (works from any cluster):"
echo "    kubectl port-forward svc/dashboard-frontend -n ${NAMESPACE} 8443:443"
echo "    then open https://localhost:8443"
echo ""
if [ -n "$NEW_SUPER_PASSWORD" ]; then
    echo "  Super-user password (new — save it now):"
    echo "    ${NEW_SUPER_PASSWORD}"
else
    echo "  Super-user password: already set earlier. Read it with:"
    echo "    kubectl get secret dashboard-super-user -n ${NAMESPACE} -o jsonpath='{.data.password}' | base64 -d; echo"
fi
echo ""
echo "  Manage it later:"
echo "    kubectl get pods -n ${NAMESPACE}"
echo "    kubectl delete namespace ${NAMESPACE}   # uninstall everything"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
