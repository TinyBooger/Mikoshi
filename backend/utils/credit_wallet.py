from __future__ import annotations

import os
from typing import Any

from sqlalchemy.orm import Session

from models import PaymentOrder, User, UserCreditWalletLedger

SIGNUP_BONUS_CREDITS = float(os.getenv("SIGNUP_BONUS_CREDITS", "200"))

FIRST_PURCHASE_TOPUP_PACKAGE_ID = "topup_first_2000"

DEFAULT_CREDIT_TOPUP_PACKAGES = [
    {"id": "topup_2000", "credits": 2000, "price_cny": 6, "label": "入门"},
    {"id": "topup_8000", "credits": 8000, "price_cny": 18, "label": "热门"},
    {"id": "topup_15000", "credits": 15000, "price_cny": 30, "label": "超值"},
]

FIRST_PURCHASE_TOPUP_PACKAGE = {
    "id": FIRST_PURCHASE_TOPUP_PACKAGE_ID,
    "credits": 2000,
    "price_cny": 1,
    "original_price_cny": 6,
    "label": "入门",
    "badge": "首购专享",
    "discount_label": "1.7折",
    "first_purchase_only": True,
    "replaces_package_id": "topup_2000",
}


def _normalize_package(raw: dict[str, Any]) -> dict[str, Any] | None:
    """Normalize a package dict �?supports both 'tokens' (legacy) and 'credits' (new) keys."""
    package_id = str(raw.get("id") or "").strip()
    if not package_id:
        return None

    # Prefer credits; fall back to tokens for legacy data
    credits = raw.get("credits")
    if credits is not None:
        try:
            credits_val = float(credits)
        except (TypeError, ValueError):
            return None
    else:
        try:
            credits_val = float(raw.get("tokens") or 0)
        except (TypeError, ValueError):
            return None

    try:
        price_cny = float(raw.get("price_cny") or 0)
    except (TypeError, ValueError):
        return None

    if credits_val <= 0 or price_cny <= 0:
        return None

    return {
        "id": package_id,
        "credits": credits_val,
        "price_cny": round(price_cny, 2),
        "label": str(raw.get("label") or "").strip() or package_id,
    }


def _serialize_packages(packages: list[dict[str, Any]]) -> str:
    return json.dumps(packages, ensure_ascii=False)


# -- Credit top-up packages (new) --------------------------------------------------

def is_first_purchase_eligible(db: Session, user_id: str | None) -> bool:
    """Return whether a user can still claim the one-time first-purchase top-up offer."""
    if not user_id:
        return False

    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        return False
    return _user_is_first_purchase_eligible(db, user)


def _user_is_first_purchase_eligible(db: Session, user: User) -> bool:
    # Only successful credit top-up orders disqualify. Pro upgrades don't count,
    # and non-purchase grants (signup/invite bonuses, admin gifts) also land in
    # purchased_credits_bought_total, so that counter can't be used here.
    completed_order = (
        db.query(PaymentOrder.out_trade_no)
        .filter(
            PaymentOrder.user_id == user.id,
            PaymentOrder.status == "success",
            PaymentOrder.order_type != "pro_upgrade",
        )
        .first()
    )
    return completed_order is None


def claim_first_purchase_eligibility(db: Session, user_id: str | None) -> bool:
    """Lock the user row and re-check eligibility so only one first-purchase order can settle."""
    if not user_id:
        return False

    user = (
        db.query(User)
        .filter(User.id == user_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not user:
        return False
    return _user_is_first_purchase_eligible(db, user)


def _all_credit_topup_packages() -> list[dict[str, Any]]:
    packages = [dict(item) for item in DEFAULT_CREDIT_TOPUP_PACKAGES]
    packages.append(dict(FIRST_PURCHASE_TOPUP_PACKAGE))
    packages.sort(key=lambda item: (item["credits"], item["price_cny"]))
    return packages


def get_credit_topup_packages(
    db: Session,
    *,
    user_id: str | None = None,
    ensure_default: bool = True,
) -> list[dict[str, Any]]:
    """Return the credit (点数) top-up packages for a user.

    Eligible first-time buyers see the ¥1 first-purchase package in place of
    the regular ¥6 entry package.
    """
    eligible = is_first_purchase_eligible(db, user_id)
    packages: list[dict[str, Any]] = []
    replaced_entry = False

    for item in DEFAULT_CREDIT_TOPUP_PACKAGES:
        if eligible and item["id"] == FIRST_PURCHASE_TOPUP_PACKAGE["replaces_package_id"]:
            packages.append(dict(FIRST_PURCHASE_TOPUP_PACKAGE))
            replaced_entry = True
            continue
        packages.append(dict(item))

    if eligible and not replaced_entry:
        packages.append(dict(FIRST_PURCHASE_TOPUP_PACKAGE))

    packages.sort(key=lambda item: (item["credits"], item["price_cny"]))
    return packages


def validate_credit_topup_package_for_user(
    db: Session,
    package: dict[str, Any],
    user_id: str | None,
) -> str | None:
    """Return an error message when the package is not purchasable by this user."""
    eligible = is_first_purchase_eligible(db, user_id)
    if package.get("first_purchase_only") and not eligible:
        return "首购优惠仅限首次购买用户"
    if eligible and package["id"] == FIRST_PURCHASE_TOPUP_PACKAGE["replaces_package_id"]:
        return "您符合首购优惠条件，请选择￥1首购充值包"
    return None


def get_credit_topup_package_by_id(db: Session, package_id: str) -> dict[str, Any] | None:
    normalized_id = str(package_id or "").strip()
    if not normalized_id:
        return None

    for package in _all_credit_topup_packages():
        if package["id"] == normalized_id:
            return dict(package)
    return None


def get_credit_topup_package_by_amount(db: Session, amount: float, tolerance: float = 0.01) -> dict[str, Any] | None:
    try:
        amount_value = float(amount)
    except (TypeError, ValueError):
        return None

    for package in _all_credit_topup_packages():
        if abs(float(package["price_cny"]) - amount_value) <= tolerance:
            return dict(package)
    return None




# -- Credit wallet operations ------------------------------------------------------

def _load_user_for_update(db: Session, user_id: str) -> User | None:
    return db.query(User).filter(User.id == user_id).with_for_update().first()



def credit_wallet(
    db: Session,
    *,
    user_id: str,
    credits: float,
    source: str,
    source_order_no: str | None = None,
    idempotency_key: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> tuple[bool, float]:
    """Add credits (点数) to a user's purchased credit balance."""
    if credits <= 0:
        raise ValueError("credits must be positive")

    if idempotency_key:
        existing = db.query(UserCreditWalletLedger).filter(UserCreditWalletLedger.idempotency_key == idempotency_key).first()
        if existing:
            return False, float(existing.credit_balance_after or 0)

    user = _load_user_for_update(db, user_id)
    if not user:
        raise ValueError("user not found")

    current_balance = float(user.purchased_credit_balance or 0)
    new_balance = current_balance + float(credits)
    user.purchased_credit_balance = new_balance
    user.purchased_credits_bought_total = float(user.purchased_credits_bought_total or 0) + float(credits)

    db.add(UserCreditWalletLedger(
        user_id=user_id,
        transaction_type="credit",
        token_amount=int(credits),  # legacy int field
        balance_after=0,  # legacy int field
        credit_amount=float(credits),
        credit_balance_after=new_balance,
        source=source,
        source_order_no=source_order_no,
        idempotency_key=idempotency_key,
        wallet_meta=metadata or {},
    ))

    db.flush()
    return True, new_balance


def consume_wallet_credits(
    db: Session,
    *,
    user_id: str,
    credits: float,
    source: str,
    source_order_no: str | None = None,
    idempotency_key: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> tuple[bool, float]:
    """Consume credits from a user's purchased credit balance. Returns (success, balance_after)."""
    if credits <= 0:
        return True, 0.0

    if idempotency_key:
        existing = db.query(UserCreditWalletLedger).filter(UserCreditWalletLedger.idempotency_key == idempotency_key).first()
        if existing:
            return True, float(existing.credit_balance_after or 0)

    user = _load_user_for_update(db, user_id)
    if not user:
        raise ValueError("user not found")

    current_balance = float(user.purchased_credit_balance or 0)
    if current_balance < float(credits):
        return False, current_balance

    new_balance = current_balance - float(credits)
    user.purchased_credit_balance = new_balance
    user.purchased_credits_consumed_total = float(user.purchased_credits_consumed_total or 0) + float(credits)

    db.add(UserCreditWalletLedger(
        user_id=user_id,
        transaction_type="consume",
        token_amount=-int(credits),  # legacy int field
        balance_after=0,  # legacy int field
        credit_amount=-float(credits),
        credit_balance_after=new_balance,
        source=source,
        source_order_no=source_order_no,
        idempotency_key=idempotency_key,
        wallet_meta=metadata or {},
    ))

    db.flush()
    return True, new_balance


def reverse_wallet_credits_for_refund(
    db: Session,
    *,
    user_id: str,
    credits: float,
    source_order_no: str,
    idempotency_key: str,
) -> dict[str, float]:
    """Reverse credits from wallet for a refund. Returns {reversed_credits, shortfall_credits, balance_after}."""
    if credits <= 0:
        return {"reversed_credits": 0.0, "shortfall_credits": 0.0, "balance_after": 0.0}

    existing = db.query(UserCreditWalletLedger).filter(UserCreditWalletLedger.idempotency_key == idempotency_key).first()
    if existing:
        return {
            "reversed_credits": abs(float(existing.credit_amount or 0)),
            "shortfall_credits": 0.0,
            "balance_after": float(existing.credit_balance_after or 0),
        }

    user = _load_user_for_update(db, user_id)
    if not user:
        raise ValueError("user not found")

    current_balance = float(user.purchased_credit_balance or 0)
    reversed_credits = min(current_balance, float(credits))
    shortfall = float(credits) - reversed_credits

    if reversed_credits > 0:
        user.purchased_credit_balance = current_balance - reversed_credits
        db.add(UserCreditWalletLedger(
            user_id=user_id,
            transaction_type="refund_reverse",
            token_amount=-int(reversed_credits),
            balance_after=0,
            credit_amount=-reversed_credits,
            credit_balance_after=float(user.purchased_credit_balance or 0),
            source="refund",
            source_order_no=source_order_no,
            idempotency_key=idempotency_key,
            wallet_meta={"shortfall_credits": shortfall},
        ))
        db.flush()

    return {
        "reversed_credits": reversed_credits,
        "shortfall_credits": shortfall,
        "balance_after": float(user.purchased_credit_balance or 0),
    }
