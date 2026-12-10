"""Beijing selection slots shared by the local runner and scheduler."""
from datetime import datetime, timedelta
from batch import BEIJING, require, timestamp

HOURS = (6, 12, 18)
RETENTION_DAYS = 5

def current_slot(now=None):
    now = (now or datetime.now(BEIJING)).astimezone(BEIJING)
    for hour in reversed(HOURS):
        value = now.replace(hour=hour, minute=0, second=0, microsecond=0)
        if value <= now:
            return value.isoformat()
    return (now - timedelta(days=1)).replace(hour=18, minute=0, second=0, microsecond=0).isoformat()

def next_slot(now=None):
    now = (now or datetime.now(BEIJING)).astimezone(BEIJING)
    for hour in HOURS:
        value = now.replace(hour=hour, minute=0, second=0, microsecond=0)
        if value > now:
            return value
    return (now + timedelta(days=1)).replace(hour=6, minute=0, second=0, microsecond=0)

def checked_slot(value, now=None):
    require(isinstance(value, str) and len(value) <= 50, "定时批次无效")
    date = timestamp(value).astimezone(BEIJING)
    now = (now or datetime.now(BEIJING)).astimezone(BEIJING)
    require(date.hour in HOURS and not (date.minute or date.second or date.microsecond),
            "定时批次须为北京时间 06:00、12:00 或 18:00")
    require(date <= now and date.date() >= now.date() - timedelta(days=RETENTION_DAYS - 1),
            "定时批次尚未到时间或已经过期")
    return date.isoformat()
