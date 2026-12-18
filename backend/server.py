from fastapi import FastAPI, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware import Middleware
from fastapi.middleware.httpsredirect import HTTPSRedirectMiddleware
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
import os
from dotenv import load_dotenv
from utils.security_middleware import (
    RateLimitMiddleware,
    SecurityHeadersMiddleware,
    RequestSizeLimitMiddleware,
    ErrorLoggingMiddleware
)
from utils.redis_client import get_redis, close_redis
from utils.upstream_bucket import start_dispensers, stop_dispensers

import logging
logging.basicConfig(level=logging.INFO)

print(f"Current working directory: {os.getcwd()}")

# Only load .env if it exists (for local dev); skip on Render
if os.path.exists("../secrets/Mikoshi.env"):
    print("Loading environment variables from .env file")
    load_dotenv("../secrets/Mikoshi.env")

from database import engine, Base, SessionLocal
# Import models so that all SQLAlchemy mappers are registered before create_all
import models  # noqa: F401
from routes import auth, character, chat, user, search, tags, scene, persona, admin, problem_report, notification, error_log, audit_log, alipay, wechat_pay, user_messages, content_ban_appeals, password, phone, user_character_config, image_generation

# Initialize error logger with database factory
from utils.error_logger import set_db_factory
set_db_factory(SessionLocal)


# Middleware
middleware = []

# App
app = FastAPI(middleware=middleware)

# Disable HTTPS redirects in development
if os.getenv("ENVIRONMENT") != "production":
    app.force_https = False  # If using FastAPI-HTTPS middleware

# Configure CORS (must run before other middleware so errors/preflights get CORS headers)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://localhost",
        "http://localhost:80",
        "https://localhost",
        "https://localhost:443",
        "http://43.138.173.199",           # Add this
        "http://43.138.173.199:80",        # Add this
        "https://43.138.173.199",          # Add this (for future SSL)
        "https://43.138.173.199:443",      # Add this (for future SSL)
    ],  # Your Vite frontend URLs
    allow_credentials=True,
    allow_methods=["*"],  # Allows all methods (GET, POST, etc.)
    allow_headers=["*"],
    expose_headers=["*"]  # Expose all headers to the frontend
)

# Add security middleware
# Note: Order matters - error logging should be early, rate limiting and security last
app.add_middleware(ErrorLoggingMiddleware)
app.add_middleware(
    RequestSizeLimitMiddleware,
    max_size=10 * 1024 * 1024,  # 10MB limit
    # Chat uploads use path-specific ceilings for JSONL import and image
    # multipart framing; each route also enforces its own file-size limit.
    path_overrides={
        "/api/chat/import": 32 * 1024 * 1024,
        "/api/chat/images": 12 * 1024 * 1024,
    },
)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(
    RateLimitMiddleware,
    requests_per_minute=100,  # Adjust based on your needs
    requests_per_hour=1000,   # Adjust based on your needs
    exempt_paths=["/api"]  # Exempt all API routes - they're legitimate frontend requests
)

# Wake up PostgreSQL database and wait for it to be available
import time
from sqlalchemy.exc import OperationalError
from sqlalchemy import text

def wait_for_neon_db(max_retries=20, delay=3):
    for attempt in range(1, max_retries + 1):
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            print(f"Database is available (attempt {attempt}).")
            return True
        except OperationalError as e:
            print(f"Attempt {attempt}: Database not available yet: {e}")
            time.sleep(delay)
    print("Failed to connect to database after retries. Exiting.")
    exit(1)

wait_for_neon_db()

# Create DB tables after confirming DB is up (models must be imported first)
Base.metadata.create_all(bind=engine)



# Serve static files (images, etc.) at /static
app.mount(
    "/static",
    StaticFiles(directory=os.path.join(os.path.dirname(__file__), "static")),
    name="static",
)

# Always include API routes
app.include_router(auth.router)
app.include_router(password.router)
app.include_router(phone.router)
app.include_router(user.router)
app.include_router(character.router)
app.include_router(chat.router)
app.include_router(search.router)
app.include_router(tags.router)
app.include_router(scene.router)
app.include_router(persona.router)
app.include_router(admin.router)
app.include_router(problem_report.router)
app.include_router(notification.router)
app.include_router(error_log.router)
app.include_router(audit_log.router)
app.include_router(alipay.router)
app.include_router(wechat_pay.router)
app.include_router(user_messages.router)
app.include_router(content_ban_appeals.router)
app.include_router(user_character_config.router)
app.include_router(image_generation.router)


# ---------------------------------------------------------------------------
# Startup / shutdown events
# ---------------------------------------------------------------------------

@app.on_event("startup")
async def startup_redis():
    """Warm up the Redis connection on app start."""
    try:
        redis = await get_redis()
        await redis.ping()
        logging.getLogger(__name__).info("Redis is ready")
        # Start upstream bucket dispensers (one per rate-limited model)
        await start_dispensers()
    except Exception:
        logging.getLogger(__name__).warning(
            "Redis is not available — rate limiting will return 503 for chat requests"
        )


@app.on_event("shutdown")
async def shutdown_redis():
    """Gracefully close the Redis connection."""
    await stop_dispensers()
    await close_redis()


# (Optional) You can still keep the async wake-up for later pings if needed

# Add this below all your existing code
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "server:app",
        host="0.0.0.0",
        port=8000,
        reload=True if os.getenv("ENVIRONMENT") != "production" else False
    )