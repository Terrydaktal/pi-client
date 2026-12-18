"""Check the actual Radiance YAML before starting a managed Pi service."""

import argparse
import json
import re
from pathlib import Path

import yaml


def unique_mapping(pairs):
    result = {}
    for key, value in pairs:
        if not isinstance(key, str) or key in result or key == "<<":
            raise ValueError(f"invalid or duplicate configuration key {key!r}")
        result[key] = value
    return result


class ProfileLoader(yaml.BaseLoader):
    # Radiance reads scalar text. PyYAML's standard boolean resolver also accepts "on" and "yes".
    def construct_mapping(self, node, deep=False):
        return unique_mapping(self.construct_pairs(node, deep=deep))


def json_mapping(path):
    value = json.loads(path.read_text(), object_pairs_hook=unique_mapping)
    if not isinstance(value, dict):
        raise TypeError(f"{path} must contain a mapping")
    return value


def matches(key, actual, expected):
    if key == "ttl" and expected == "0s":
        # Radiance defaults to zero if neither the model nor defaults sets a TTL.
        return actual is None or (
            isinstance(actual, str)
            and re.fullmatch(r"0{1,12}(?:ms|s|m|h)?", actual) is not None
        )
    if isinstance(expected, bool):
        return actual == str(expected).lower()
    if isinstance(expected, int):
        return (
            isinstance(actual, str)
            and re.fullmatch(r"[+\-]?[0-9]+", actual) is not None
            and int(actual) == expected
        )
    return actual == expected


def check_config(document, policy, *, source, model=None):
    required = {"ttl", "park", "max-num-seqs", "coherence-chat-scheduling"}
    if missing := required - policy.keys():
        raise ValueError(f"shared policy is missing {', '.join(sorted(missing))}")
    config = yaml.load(document, Loader=ProfileLoader)
    models = config.get("models") if isinstance(config, dict) else None
    if (
        not isinstance(models, dict)
        or not models
        or (model is not None and model not in models)
    ):
        raise ValueError(
            f"{source}: missing deployed model {model!r}"
            if model
            else f"{source}: missing deployed models"
        )
    defaults = config.get("defaults", {})
    if not isinstance(defaults, dict):
        raise TypeError(f"{source}: invalid Radiance defaults")
    for name, settings in models.items():
        if not isinstance(settings, dict):
            raise TypeError(f"{source}: invalid settings for {name!r}")
        for key, expected in policy.items():
            actual = settings.get(key, defaults.get(key))
            if not matches(key, actual, expected):
                raise ValueError(
                    f"{source}/{name}: deployed {key}={actual!r}; shared policy requires {expected!r}"
                )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("policy", type=Path)
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    try:
        check_config(
            args.config.read_text(), json_mapping(args.policy), source=args.config
        )
    except (OSError, TypeError, ValueError, yaml.YAMLError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
