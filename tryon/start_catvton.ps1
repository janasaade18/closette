# Starts the CatVTON GPU try-on worker inside WSL2 Ubuntu-22.04 on port 8095.
# Requires /root/tryon/.env.worker with TRYON_API_KEY matching TRYON_WORKER_KEY in Nest .env.
wsl -d Ubuntu-22.04 -u root -- /root/tryon/start_catvton.sh
