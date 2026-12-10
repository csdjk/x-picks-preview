"""Invariants for private evidence-based publication analysis (synthetic posts only)."""
import copy
import math
import unittest
from datetime import datetime, timedelta

from analytics_model import BEIJING, METRICS, normalize_collection, analyze_collection
from analytics_report import build_report

NOW = datetime(2026, 12, 10, 11, 30, tzinfo=BEIJING)


def post(number=1, *, now=NOW, age=72, scope="game", engagements=100, impressions=1000, kind="post"):
    ident = str(1000000000000000000 + number)
    return {
        "id": ident, "url": f"https://x.com/fixture_dev/status/{ident}", "author": "fixture_dev",
        "published_at": (now-timedelta(hours=age)).isoformat(), "published_precision": "second",
        "text": "Synthetic verified rendering example.", "kind": kind, "scope": scope,
        "scope_source": "verified_content", "media_type": "video",
        "metrics": {"impressions": impressions, "engagements": engagements, "likes": 30, "replies": 5, "reposts": 5, "bookmarks": 0},
        "metric_precision": {key: "exact" for key in METRICS}, "metric_display": {"bookmarks": "0"},
        "metrics_source": "post_analytics", "observed_at": now.isoformat(),
        "evidence": [{"url": "https://x.com/i/account_analytics", "observed_at": now.isoformat(), "label": "Synthetic CSV"}],
    }


def collection(posts=None, *, now=NOW):
    return {"version": 1, "platform": "x", "account": {"handle": "fixture_dev"},
            "window": {"start": (now-timedelta(days=28)).isoformat(), "end": now.isoformat()},
            "collected_at": now.isoformat(), "posts": [post(now=now)] if posts is None else posts,
            "coverage": {"requested_posts": 100, "unavailable": [], "notes": []}}


def cohort(start=1, *, now=NOW, unknown=False):
    result = [post(start+i, now=now, scope="game" if i < 5 else "ai", engagements=100 if i < 5 else 20) for i in range(10)]
    if unknown:
        for row in result:
            row["scope_source"] = "unverified"
    return result


class AnalysisNormalizationTests(unittest.TestCase):
    def test_missing_is_not_zero_and_display_is_preserved(self):
        value = normalize_collection(collection(), now=NOW)["posts"][0]
        self.assertIsNone(value["metrics"]["views"])
        self.assertEqual(value["metrics"]["bookmarks"], 0)
        self.assertEqual(value["metric_display"]["bookmarks"], "0")
        self.assertEqual(value["metric_precision"]["views"], "unknown")

    def test_owner_and_post_identity_must_match(self):
        for alter in (lambda p: p.update(author="someone"), lambda p: p.update(id="22"),
                      lambda p: p.update(url=p["url"].replace("fixture_dev", "someone")),
                      lambda p: p.update(url="https://x.com.evil.test/a/status/123")):
            raw = collection()
            alter(raw["posts"][0])
            with self.assertRaises(ValueError):
                normalize_collection(raw, now=NOW)
        with self.assertRaises(ValueError):
            normalize_collection(collection(), expected_handle="someone", now=NOW)

    def test_evidence_does_not_accept_authentication_parameters(self):
        raw = collection()
        raw["posts"][0]["evidence"][0]["url"] += "?token=secret"
        with self.assertRaises(ValueError):
            normalize_collection(raw, now=NOW)

    def test_metrics_are_counts_not_booleans_negative_or_nan(self):
        for bad in (True, -1, float("nan"), float("inf"), 2.3, "1.2K"):
            raw = collection()
            raw["posts"][0]["metrics"]["impressions"] = bad
            with self.subTest(value=bad), self.assertRaises(ValueError):
                normalize_collection(raw, now=NOW)

    def test_duplicate_snapshots_do_not_inflate_sample_or_counts(self):
        first = post()
        second = copy.deepcopy(first)
        second["observed_at"] = (NOW+timedelta(minutes=1)).isoformat()
        second["metrics"]["impressions"] = 1500
        raw = collection([first, second], now=NOW+timedelta(minutes=1))
        result = normalize_collection(raw, now=NOW+timedelta(minutes=1))
        self.assertEqual(len(result["posts"]), 1)
        self.assertEqual(result["posts"][0]["metrics"]["impressions"], 1500)
        self.assertEqual(result["coverage"]["duplicate_observations"], 1)

    def test_duplicate_provenance_survives_normalize_then_build(self):
        raw = collection([post(), post()])
        normalized = normalize_collection(raw, now=NOW)
        report = build_report(normalized, "fixture-duplicate", now=NOW)
        self.assertEqual(report["coverage"]["duplicate_observations"], 1)
        self.assertEqual(report["coverage"]["confirmed_posts"], 1)

    def test_date_only_is_preserved_without_inventing_hour(self):
        raw = collection()
        item = raw["posts"][0]
        item.update(published_at=None, published_date="2026-12-06", published_precision="day",
                    published_date_basis="platform_export_day")
        normalized = normalize_collection(raw, now=NOW)
        value = analyze_collection(normalized, now=NOW)["posts"][0]
        self.assertIsNone(value["published_at"])
        self.assertIsNone(value["features"]["time_window"])
        self.assertTrue(value["mature"])
        self.assertFalse(value["learning_eligible"])
        self.assertEqual(value["published_date_basis"], "platform_export_day")
        self.assertGreater(value["age_hours_upper"], value["age_hours"])

    def test_date_only_windows_and_account_periods_are_not_fake_timestamps(self):
        raw = collection()
        raw["window"] = {"start": "2026-11-13", "end": "2026-12-10",
                         "date_basis": "platform_export_day", "includes_partial_day": True}
        raw["account_metrics"] = {"metrics": {"impressions": 50000},
            "period": {"start": "2026-11-13", "end": "2026-12-10"},
            "source_url": "https://x.com/i/account_analytics", "observed_at": NOW.isoformat(),
            "aggregation": "sum_of_official_daily_export", "includes_posts_and_replies": True}
        normalized = normalize_collection(raw, now=NOW)
        self.assertEqual(normalized["window"]["start"], "2026-11-13")
        self.assertEqual(normalized["window"]["precision"], "day")
        self.assertTrue(normalized["posts"][0]["in_window"])
        self.assertEqual(normalized["account_metrics"]["period"]["end"], "2026-12-10")
        self.assertTrue(normalized["account_metrics"]["includes_posts_and_replies"])
        self.assertEqual(normalize_collection(normalized, now=NOW), normalized)

    def test_evidence_allows_only_public_analytics_filters(self):
        raw = collection()
        url = "https://x.com/i/account_analytics/content?type=posts&sort=date&dir=desc&days=28"
        raw["posts"][0]["evidence"][0]["url"] = url
        self.assertEqual(normalize_collection(raw, now=NOW)["posts"][0]["evidence"][0]["url"], url)
        for suffix in ("&token=secret", "&days=30", "&dir=sideways"):
            raw["posts"][0]["evidence"][0]["url"] = url + suffix
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                normalize_collection(raw, now=NOW)

    def test_prompt_lock_metadata_survives_normalization_as_strict_boolean(self):
        raw = collection()
        self.assertFalse(normalize_collection(raw, now=NOW)["posts"][0]["prompt_locked"])
        raw["posts"][0]["prompt_locked"] = True
        normalized = normalize_collection(raw, now=NOW)
        self.assertTrue(build_report(normalized, "fixture-locked", now=NOW)["posts"][0]["prompt_locked"])
        for bad in (1, "true", None):
            raw["posts"][0]["prompt_locked"] = bad
            with self.subTest(value=bad), self.assertRaises(ValueError):
                normalize_collection(raw, now=NOW)

    def test_private_unrecognized_fields_are_not_forwarded(self):
        raw = collection()
        raw["cookies"] = "private"
        raw["posts"][0]["authorization"] = "private"
        raw["account"]["session"] = "private"
        result = normalize_collection(raw, now=NOW)
        self.assertNotIn("cookies", result)
        self.assertNotIn("authorization", result["posts"][0])
        self.assertNotIn("session", result["account"])

    def test_future_observation_and_missing_evidence_rejected(self):
        raw = collection()
        raw["posts"][0]["observed_at"] = (NOW+timedelta(hours=1)).isoformat()
        with self.assertRaises(ValueError):
            normalize_collection(raw, now=NOW)
        raw = collection()
        raw["posts"][0]["evidence"] = []
        with self.assertRaises(ValueError):
            normalize_collection(raw, now=NOW)


class AnalysisMetricsTests(unittest.TestCase):
    def analyzed(self, rows, **kwargs):
        return analyze_collection(normalize_collection(collection(rows), now=NOW), now=NOW, **kwargs)

    def test_public_views_and_impressions_have_distinct_denominators(self):
        official = post(1)
        public = post(2)
        public["metrics_source"] = "public_post"
        public["metrics"]["views"] = 2000
        public["metrics"]["impressions"] = None
        public["metrics"]["engagements"] = None
        result = self.analyzed([official, public])
        all_rows = {p["id"]: p for p in result["posts"]}
        self.assertEqual(all_rows[official["id"]]["rate_basis"], "official_engagements_per_impression")
        self.assertEqual(all_rows[public["id"]]["rate_basis"], "core_interactions_per_views")
        self.assertAlmostEqual(all_rows[public["id"]]["rates"]["core_interaction_rate"]["value"], 2)
        rates = [r for r in result["rankings"] if r["key"] == "core_interaction_rate"]
        self.assertEqual({r["basis"] for r in rates}, {"per_impression", "per_public_view"})

    def test_unread_metric_prevents_derived_core_rate(self):
        p = post()
        p["metrics"]["likes"] = None
        result = self.analyzed([p])["posts"][0]
        self.assertIsNone(result["rates"]["core_interaction_rate"])
        self.assertIsNotNone(result["rates"]["official_engagement_rate"])

    def test_zero_denominator_is_not_zero_rate(self):
        p = post(impressions=0, engagements=0)
        result = self.analyzed([p])["posts"][0]
        self.assertIsNone(result["comparison_rate"])
        self.assertFalse(result["analysis_eligible"])

    def test_replies_and_unknown_types_do_not_enter_strategy(self):
        rows = [post(1, kind="reply"), post(2, kind="unknown"), post(3)]
        result = self.analyzed(rows)
        self.assertEqual(result["coverage"]["observed_posts"], 3)
        self.assertEqual(result["coverage"]["confirmed_posts"], 1)
        self.assertEqual(result["coverage"]["comparable_posts"], 1)

    def test_new_posts_are_observations_only(self):
        result = self.analyzed([post(age=12)])
        self.assertFalse(result["posts"][0]["mature"])
        self.assertFalse(result["posts"][0]["analysis_eligible"])
        self.assertFalse(result["strategy_changes"])

    def test_unrelated_and_unverified_topics_cannot_teach_copy_style(self):
        rows = cohort()
        for item in rows[:5]:
            item["scope"] = "unknown"
            item["text"] = "Synthetic unrelated social post!!!"
        for item in rows[5:]:
            item["analysis_exclusion"] = "off_topic"
        result = self.analyzed(rows)
        self.assertEqual(result["coverage"]["comparable_posts"], 0)
        self.assertFalse(result["comparisons"])
        self.assertFalse(result["strategy_changes"])

    def test_account_totals_are_not_added_to_post_counts(self):
        raw = collection([post()])
        raw["account_metrics"] = {"metrics": {"impressions": 50000}, "metric_precision": {"impressions": "exact"},
                                  "observed_at": NOW.isoformat(), "source_url": "https://x.com/i/account_analytics"}
        result = analyze_collection(normalize_collection(raw, now=NOW), now=NOW)
        values = {m["key"]: m["value"] for m in result["metrics"]}
        self.assertEqual(values["account_impressions"], 50000)
        self.assertEqual(values["impressions"], 1000)

    def test_later_report_does_not_age_old_measurements_into_maturity(self):
        raw = collection([post(age=6)])
        normalized = normalize_collection(raw, now=NOW)
        result = analyze_collection(normalized, now=NOW+timedelta(days=3))
        self.assertAlmostEqual(result["posts"][0]["age_hours"], 6)
        self.assertFalse(result["posts"][0]["mature"])

    def test_out_of_window_records_are_retained_but_not_compared(self):
        result = self.analyzed([post(age=1000)])
        self.assertEqual(result["coverage"]["observed_posts"], 1)
        self.assertEqual(result["coverage"]["outside_window_posts"], 1)
        self.assertEqual(result["coverage"]["confirmed_posts"], 0)
        self.assertFalse(result["posts"][0]["analysis_eligible"])

    def test_public_metrics_cannot_claim_owner_impressions(self):
        raw = collection()
        raw["posts"][0]["metrics_source"] = "public_post"
        with self.assertRaises(ValueError):
            normalize_collection(raw, now=NOW)

    def test_no_text_does_not_invent_a_copy_style(self):
        row = post()
        row["text"] = ""
        result = self.analyzed([row])["posts"][0]
        self.assertIsNone(result["features"]["copy_length"])
        self.assertIsNone(result["features"]["hook_style"])

    def test_flattened_csv_text_cannot_claim_a_first_line_hook(self):
        row = post()
        row.update(text="Statement. Later detail!", text_format="csv_whitespace_collapsed",
                   text_source="official_content_csv")
        result = self.analyzed([row])["posts"][0]
        self.assertIsNone(result["features"]["hook_style"])
        self.assertEqual(result["features"]["copy_length"], "short")
        self.assertEqual(result["text_source"], "official_content_csv")

    def test_exposure_orders_of_magnitude_are_not_compared(self):
        rows = cohort()
        for item in rows[5:]:
            item["metrics"]["impressions"] = 1000000
        result = self.analyzed(rows)
        self.assertFalse(result["comparisons"])

    def test_simpson_reversal_does_not_create_an_effect(self):
        rows = []
        n = 1
        # Both cohorts have identical treatment/control rates. Their sample mix
        # differs strongly, so pooling raw post rates would show a false effect.
        for age, amount, a_count, b_count in ((72, 100, 8, 2), (120, 10, 2, 8)):
            for scope, count in (("game", a_count), ("ai", b_count)):
                for _ in range(count):
                    rows.append(post(n, age=age, scope=scope, engagements=amount))
                    n += 1
        comparisons = self.analyzed(rows)["comparisons"]
        game = next(c for c in comparisons if c["dimension"] == "scope" and c["value"] == "game")
        self.assertAlmostEqual(game["ratio"], 1.0)
        self.assertEqual(game["direction"], "observe")


class AnalysisLearningTests(unittest.TestCase):
    def prior(self, start=1, *, owner="fixture_dev"):
        past = NOW-timedelta(days=3)
        result = build_report(collection(cohort(start, now=past), now=past), "prior", now=past)
        result["account"]["handle"] = owner
        return result

    def current(self, rows=None, previous=(), policy=None):
        return build_report(collection(rows if rows is not None else cohort(1000)), "current", now=NOW,
                            previous_reports=previous, policy=policy)

    def test_first_report_is_not_automatic_evidence(self):
        report = self.current()
        self.assertTrue(report["hypotheses"])
        self.assertFalse(report["strategy_changes"])

    def test_same_post_ids_in_repeated_reports_are_not_replication(self):
        report = self.current(cohort(1), [self.prior()])
        self.assertFalse(report["strategy_changes"])

    def test_new_comparable_evidence_can_adjust_only_allowed_dimensions(self):
        report = self.current(previous=[self.prior()])
        self.assertTrue(report["strategy_changes"])
        for change in report["strategy_changes"]:
            self.assertIn(change["dimension"], {"scope", "media_type"})
            self.assertAlmostEqual(abs(change["new_weight"]-change["previous_weight"]), .05)
            self.assertEqual(change["expires_at"], (NOW+timedelta(days=14)).isoformat())
        self.assertEqual(len({c["dimension"] for c in report["strategy_changes"]}), 1)

    def test_replaying_current_cohort_cannot_reuse_an_older_baseline(self):
        previous = self.prior()
        second = self.prior(1000)
        second["id"] = "second"
        report = self.current(cohort(1000), [second, previous])
        self.assertTrue(report["comparisons"])
        self.assertFalse(report["strategy_changes"])

    def test_adjustments_are_bounded(self):
        report = self.current(previous=[self.prior()], policy={"weights": {"scope": {"game": 1.15, "ai": .85}}})
        self.assertFalse(report["strategy_changes"])

    def test_other_account_is_not_previous_evidence(self):
        report = self.current(previous=[self.prior(owner="someone_else")])
        self.assertFalse(report["strategy_changes"])

    def test_rounding_and_day_only_disable_automatic_learning(self):
        for kind in ("rounding", "day"):
            rows = cohort(1000)
            for item in rows:
                if kind == "rounding":
                    item["metric_precision"]["engagements"] = "rounded"
                else:
                    item.update(published_at=None, published_date="2026-12-06", published_precision="day")
            with self.subTest(kind=kind):
                self.assertFalse(self.current(rows, [self.prior()])["strategy_changes"])

    def test_previous_weak_or_inexact_evidence_is_not_replication(self):
        previous = self.prior()
        for item in previous["comparisons"]:
            item["eligible_learning_ids"] = []
        self.assertFalse(self.current(previous=[previous])["strategy_changes"])

    def test_insufficient_groups_do_not_change_policy(self):
        self.assertFalse(self.current(cohort(1000)[:8], [self.prior()])["strategy_changes"])


if __name__ == "__main__":
    unittest.main()
