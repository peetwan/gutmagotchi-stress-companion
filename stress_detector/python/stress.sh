#!/usr/bin/env bash
# stress.sh — script ควบคุม container ของ AIoT Stress Detector
#
# วิธีใช้ (รันใน UNO Q terminal จากโฟลเดอร์ python/):
#     bash stress.sh start     # เริ่ม container ใหม่ (clean + recovery)
#     bash stress.sh stop      # หยุด + ลบ container
#     bash stress.sh status    # report สถานะระบบ
#     bash stress.sh logs      # ดู live stress score
#     bash stress.sh recover   # force restart (BT + container)
#     bash stress.sh watch     # foreground watchdog — restart อัตโนมัติ
#     bash stress.sh test      # 10s sensor sanity test
#
# Self-recovery จัดการได้:
#   - Bluetooth adapter DOWN  →  hciconfig hci0 up
#   - Container มีอยู่แล้ว    →  docker rm -f
#   - Container crashed       →  watchdog restart ให้
#   - Image หาย              →  แจ้ง user ชัดเจน ไม่ล้มเงียบ

set -u
trap 'echo "[stress.sh] interrupted"; exit 130' INT

# ============================================================
# CONFIG  — override ผ่าน env var ได้
# ============================================================
CONTAINER="${STRESS_CONTAINER:-stress_ble}"
# Default image = Arduino App Lab's Python base image (ตัวที่ App Lab ใช้เอง)
# Override ด้วย STRESS_IMAGE env var ถ้าจำเป็น
IMAGE="${STRESS_IMAGE:-ghcr.io/arduino/app-bricks/python-apps-base:0.10.1}"
BRAIN_DIR="$(cd "$(dirname "$0")" && pwd)"
WARMUP_SECS=100   # baseline ต้อง warmup 100 samples ก่อน channel จะให้ค่าเต็ม

# Color codes (auto-disable ถ้าไม่ใช่ terminal)
if [ -t 1 ]; then
  G='\033[0;32m'; R='\033[0;31m'; Y='\033[1;33m'; B='\033[0;34m'; N='\033[0m'
else
  G=''; R=''; Y=''; B=''; N=''
fi
step() { printf "${B}[step]${N} %s\n" "$*"; }
ok()   { printf "${G}[ ok ]${N} %s\n" "$*"; }
bad()  { printf "${R}[fail]${N} %s\n" "$*"; }
warn() { printf "${Y}[warn]${N} %s\n" "$*"; }

# ============================================================
# Probes — check ระบบ
# ============================================================
have_docker() { command -v docker >/dev/null 2>&1; }
have_hci()    { command -v hciconfig >/dev/null 2>&1; }

container_running() {
  docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"
}
container_exists() {
  docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"
}
image_exists() {
  docker image inspect "$IMAGE" >/dev/null 2>&1
}
infer_image_from_prev() {
  # ถ้ามี container เก่าอยู่ → reuse image ของมัน (กัน crash จาก default tag)
  local img
  img=$(docker inspect "$CONTAINER" --format '{{.Config.Image}}' 2>/dev/null || true)
  [ -n "$img" ] && echo "$img"
}

# ============================================================
# Bluetooth recovery — fix BT DOWN อัตโนมัติ
# ============================================================
bt_up() {
  if ! have_hci; then
    warn "hciconfig not available — skipping BT check"
    return 0
  fi
  step "Bluetooth adapter check..."
  if hciconfig hci0 2>/dev/null | grep -q "UP RUNNING"; then
    ok "Bluetooth UP"
    return 0
  fi
  warn "Bluetooth DOWN — attempting recovery"
  # Soft reset sequence — stop service + hci down/up + start service
  sudo systemctl stop bluetooth 2>/dev/null || true
  sleep 1
  sudo hciconfig hci0 down 2>/dev/null || true
  sleep 1
  sudo hciconfig hci0 up 2>/dev/null || true
  sudo systemctl start bluetooth 2>/dev/null || true
  sleep 2
  if hciconfig hci0 2>/dev/null | grep -q "UP RUNNING"; then
    ok "Bluetooth recovered"
    return 0
  fi
  # ถ้ายังไม่ขึ้น = QCA BT firmware crash — ต้อง reboot อย่างเดียว
  bad "Bluetooth still DOWN. Try: sudo reboot"
  return 1
}

# ============================================================
# Container lifecycle
# ============================================================
cleanup_container() {
  # ลบ container เก่าก่อน start ใหม่ (กัน "name already in use")
  if container_exists; then
    step "Removing old container..."
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    ok "Old container removed"
  fi
}

ensure_image() {
  # ตรวจว่ามี image พร้อมใช้ — ถ้าไม่มี try ดึง image จาก container เก่า
  if image_exists; then return 0; fi
  local prev
  prev=$(infer_image_from_prev)
  if [ -n "$prev" ] && docker image inspect "$prev" >/dev/null 2>&1; then
    warn "Image $IMAGE not found — using previous: $prev"
    IMAGE="$prev"
    return 0
  fi
  bad "Docker image '$IMAGE' not found locally."
  cat <<EOF

  ตั้ง image ที่ถูกต้องด้วย:
      export STRESS_IMAGE=<your-image-name>
      bash stress.sh start

  หรือดู image ที่มีอยู่:
      docker images
EOF
  return 1
}

start_container() {
  ensure_image || return 1
  step "Starting $CONTAINER (image: $IMAGE)..."
  # App Lab's python-apps-base image มี /run.sh entrypoint ที่คาดว่ามี
  # pre-populated venv ที่ /app/.cache/.venv — bypass ด้วย --entrypoint python3
  # รัน main.py ตรงๆ + --user 0 (root) ให้เขียน /app/.cache ได้
  # Mount สำคัญ:
  #   /var/run/dbus           → ให้ bleak คุย BlueZ ได้
  #   /run/arduino-router.sock → ให้ Bridge RPC คุยกับ MCU ได้
  #   $BRAIN_DIR:/app/python  → mount โค้ดเข้า container (live edit ได้)
  docker run -d \
    --name "$CONTAINER" \
    --network host \
    --add-host=msgpack-rpc-router:127.0.0.1 \
    -v /var/run/dbus:/var/run/dbus \
    -v /run/arduino-router.sock:/run/arduino-router.sock \
    -v "$BRAIN_DIR:/app/python" \
    -w /app/python \
    --user 0 \
    --entrypoint python3 \
    --restart unless-stopped \
    "$IMAGE" main.py >/dev/null
  sleep 2
  if container_running; then
    ok "Container started"
    return 0
  fi
  bad "Container failed to start. Last logs:"
  docker logs "$CONTAINER" 2>&1 | tail -20
  return 1
}

# ============================================================
# RPC helpers — call Bridge methods ใน MCU จาก inside container
# ============================================================
rpc_call() {
  local method="$1"
  docker exec "$CONTAINER" python3 -c "
from arduino.app_utils import Bridge
try:
    print(Bridge.call('$method'))
except Exception as e:
    print('ERROR:', e)
" 2>&1
}

# ============================================================
# Subcommands — แต่ละ command ที่ user เรียกได้
# ============================================================
cmd_start() {
  have_docker || { bad "docker not installed"; exit 1; }
  bt_up
  cleanup_container
  start_container || exit 1
  echo ""
  ok "Brain is running. Baseline warmup = ${WARMUP_SECS}s before channels go live."
  echo ""
  echo "  Watch live:   bash stress.sh logs"
  echo "  Health check: bash stress.sh status   (after ~${WARMUP_SECS}s)"
  echo "  Sanity test:  bash stress.sh test"
}

cmd_stop() {
  step "Stopping..."
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  ok "Stopped"
}

cmd_logs() {
  # tail logs แบบ live + filter เฉพาะบรรทัด stress score + BLE message
  if ! container_running; then
    bad "Container not running. Run: bash stress.sh start"
    exit 1
  fi
  echo "  (Ctrl+C to exit. Showing only stress score lines.)"
  echo ""
  docker logs -f --tail 5 "$CONTAINER" 2>&1 | grep --line-buffered -E "^S=|\[nano-ble\]|ERROR"
}

cmd_status() {
  # Health report — เช็คทุก layer ของระบบ
  echo ""
  printf "${B}━━━ AIoT Stress Detector — System Health ━━━${N}\n"

  # 1) Bluetooth
  if have_hci && hciconfig hci0 2>/dev/null | grep -q "UP RUNNING"; then
    ok "Bluetooth adapter:  UP"
  else
    bad "Bluetooth adapter:  DOWN   →   bash stress.sh recover"
  fi

  # 2) Container
  if container_running; then
    ok "Container:          running"
  else
    bad "Container:          stopped   →   bash stress.sh start"
    echo ""
    return 1
  fi

  # 3) MCU sketch — เช็คผ่าน RPC ว่า MCU ตอบสนอง + Modulinos init ได้
  local init debug csv
  init=$(rpc_call check_init)
  if echo "$init" | grep -q "distance="; then
    ok "MCU Bridge:         alive"
    printf "      %s\n" "$init"
    echo "$init" | grep -q "distance=0" && warn "→ Distance Modulino not initialized"
    echo "$init" | grep -q "movement=0" && warn "→ Movement Modulino not initialized"
    echo "$init" | grep -q "thermo=0"   && warn "→ Thermo Modulino not initialized"
  else
    bad "MCU Bridge:         not responding"
    echo "      $init"
    echo "      → App Lab → Run to re-flash sensor_hub_v6.ino"
    echo ""
    return 1
  fi

  # 4) Sensor data ไหลเข้าจริงไหม
  debug=$(rpc_call get_debug)
  printf "      %s\n" "$debug"
  if echo "$debug" | grep -q "n=0"; then
    warn "→ Distance n=0  (sensor not producing readings — power-cycle stack)"
  fi
  if echo "$debug" | grep -q "imu_n=0"; then
    warn "→ Movement imu_n=0  (IMU not reading — power-cycle stack)"
  fi

  # 5) CSV frame check
  csv=$(rpc_call read_sensors)
  printf "      csv: %s\n" "$csv"

  # 6) BLE Nano — ดูจาก log message
  if docker logs "$CONTAINER" 2>&1 | grep -q "\[nano-ble\] connected"; then
    ok "BLE Nano:           connected"
  else
    warn "BLE Nano:           not connected"
    echo "      → Power-cycle the Nano 33 BLE board (USB)"
  fi

  # 7) Stress lines ล่าสุด
  echo ""
  printf "${B}Latest stress output:${N}\n"
  docker logs "$CONTAINER" 2>&1 | grep -E "^S=" | tail -3 || warn "No stress output yet (still warming up?)"
  echo ""
}

cmd_recover() {
  # Full recovery — BT + container แบบไม่ต้องคิด
  step "Full recovery sequence..."
  bt_up || true
  cleanup_container
  start_container || exit 1
  ok "Recovered. Check status in 30s: bash stress.sh status"
}

cmd_test() {
  # 10 วินาที sanity test — แสดง raw debug ทุกวินาที
  # ตอน test ผู้ใช้ควรเคาะโต๊ะ / พูดดัง / ขยับมือ เพื่อให้ d, n, imu_n เพิ่มขึ้น
  if ! container_running; then
    bad "Container not running. Start it first: bash stress.sh start"
    exit 1
  fi
  step "10-second sensor sanity test..."
  echo ""
  echo "  Watching debug output — TAP the desk, TALK loudly, MOVE your hand:"
  echo ""
  for i in $(seq 1 10); do
    local d
    d=$(rpc_call get_debug | sed 's/^/    /')
    printf "  [%2d] %s\n" "$i" "$d"
    sleep 1
  done
  echo ""
  ok "Test done. If d=, n=, imu_n= are all growing → sensors are alive."
}

cmd_watch() {
  # Watchdog loop — auto restart ถ้า container ตาย
  step "Watchdog mode — Ctrl+C to stop"
  bt_up || true
  while true; do
    if ! container_running; then
      warn "$(date '+%H:%M:%S') container down — restarting"
      bt_up || true
      cleanup_container
      start_container || warn "restart failed, retrying in 30s"
    fi
    sleep 15
  done
}

# ============================================================
# Telegram bot subcommand (ไม่ใช้ใน demo หลัก — เก็บไว้สำหรับ Phase 2 active learning)
# ============================================================
cmd_bot() {
  local sub="${1:-status}"
  local bot_dir="$BRAIN_DIR/bot"
  local bot_pidfile="$bot_dir/bot.pid"
  local bot_log="$bot_dir/bot.log"
  local env_file="$bot_dir/.env"

  case "$sub" in
    start)
      [ -f "$env_file" ] || { bad "$env_file missing — copy .env.example and fill it"; return 1; }
      if [ -f "$bot_pidfile" ] && kill -0 "$(cat "$bot_pidfile")" 2>/dev/null; then
        warn "Bot already running (pid $(cat "$bot_pidfile"))"
        return 0
      fi
      step "Starting Telegram bot..."
      ( cd "$bot_dir" && set -a && . ./.env && set +a && \
        nohup python3 telegram_bot.py >> "$bot_log" 2>&1 & echo $! > "$bot_pidfile" )
      sleep 1
      if kill -0 "$(cat "$bot_pidfile")" 2>/dev/null; then
        ok "Bot started (pid $(cat "$bot_pidfile")). Tail: bash stress.sh bot logs"
      else
        bad "Bot failed to start. Last log:"
        tail -20 "$bot_log" 2>/dev/null
        return 1
      fi
      ;;
    stop)
      if [ -f "$bot_pidfile" ]; then
        local pid; pid=$(cat "$bot_pidfile")
        kill "$pid" 2>/dev/null && ok "Bot stopped (pid $pid)" || warn "Bot wasn't running"
        rm -f "$bot_pidfile"
      else
        pkill -f telegram_bot.py 2>/dev/null && ok "Bot stopped" || warn "No bot process found"
      fi
      ;;
    status)
      if [ -f "$bot_pidfile" ] && kill -0 "$(cat "$bot_pidfile")" 2>/dev/null; then
        ok "Bot running (pid $(cat "$bot_pidfile"))"
        if [ -f "$bot_dir/.authorized_chat" ]; then
          ok "Authorized chat_id: $(cat "$bot_dir/.authorized_chat")"
        else
          warn "No authorized chat yet — send /start <TOKEN> from your Telegram"
        fi
      else
        bad "Bot not running"
      fi
      ;;
    logs)
      [ -f "$bot_log" ] || { bad "No bot.log yet"; return 1; }
      tail -f "$bot_log"
      ;;
    reset)
      rm -f "$bot_dir/.authorized_chat"
      ok "Auth lock cleared. Re-pair with /start <TOKEN> on Telegram."
      ;;
    *)
      cat <<EOF
${B}bash stress.sh bot${N} — Telegram operator bot control

  ${G}bot start${N}     start the bot (uses bot/.env)
  ${G}bot stop${N}      stop the bot
  ${G}bot status${N}    is the bot running? who is authorized?
  ${G}bot logs${N}      tail bot.log
  ${G}bot reset${N}     clear auth lock to allow re-pairing

First-time setup: see bot/README.md
EOF
      ;;
  esac
}

cmd_help() {
  cat <<EOF
${B}stress.sh${N} — AIoT Stress Detector control

  ${G}bash stress.sh start${N}        clean start + auto BT recovery
  ${G}bash stress.sh stop${N}         stop and remove container
  ${G}bash stress.sh status${N}       one-shot health report (BT/MCU/BLE/sensors)
  ${G}bash stress.sh logs${N}         live tail of stress output (Ctrl+C exits)
  ${G}bash stress.sh recover${N}      force full restart
  ${G}bash stress.sh watch${N}        run as foreground watchdog (auto-restart)
  ${G}bash stress.sh test${N}         10s sensor sanity test
  ${G}bash stress.sh bot <sub>${N}    Telegram operator bot (start/stop/status/logs/reset)
  ${G}bash stress.sh help${N}         this help

Config (env vars):
  STRESS_CONTAINER  (default: stress_ble)
  STRESS_IMAGE      (default: stress_ble:latest — auto-inferred if missing)
EOF
}

# ============================================================
# Main — dispatch ตาม subcommand ที่ user เลือก
# ============================================================
case "${1:-help}" in
  start)    cmd_start ;;
  stop)     cmd_stop ;;
  status)   cmd_status ;;
  logs)     cmd_logs ;;
  recover)  cmd_recover ;;
  watch)    cmd_watch ;;
  test)     cmd_test ;;
  bot)      shift; cmd_bot "$@" ;;
  help|-h|--help) cmd_help ;;
  *) bad "Unknown command: $1"; echo ""; cmd_help; exit 1 ;;
esac
