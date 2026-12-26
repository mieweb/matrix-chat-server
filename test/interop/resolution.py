"""Compare signed test forks with the resolver from the isolated Synapse install."""

import asyncio
import json
import sys

import synapse.event_auth  # Initialise auth before importing Synapse's state package.
from synapse.api.room_versions import RoomVersions
from synapse.events import make_event_from_dict
from synapse.state.v2 import StateDifference, resolve_events_with_store


class Fixture:
    # All signed events are in the resolver's unpersisted event map. Do not
    # supply any precomputed state difference or auth decisions from the test.
    async def get_events(self, event_ids, allow_rejected=False):
        assert not event_ids
        return {}

    async def get_auth_chain_difference(self, room_id, state_sets, *args):
        assert not any(state_sets)
        return StateDifference(set(), None)

    async def sleep(self, duration):
        await asyncio.sleep(0)


async def compare(case):
    version = RoomVersions.V11
    events = [make_event_from_dict(pdu, version) for pdu in case["pdus"]]
    by_id = {event.event_id: event for event in events}
    states = []
    for head in case["heads"]:
        state = {}
        while head:
            event = by_id[head]
            state.setdefault((event.type, event.state_key), head)
            parents = event.prev_event_ids()
            assert len(parents) <= 1
            head = parents[0] if parents else None
        states.append(state)
    fixture = Fixture()
    actual = await resolve_events_with_store(
        fixture, events[0].room_id, version, states, by_id, fixture
    )
    assert sorted(actual.values()) == case["resolved"], case["name"]
    print("TypeScript and Synapse agree on", case["name"])


for vector in json.load(sys.stdin):
    asyncio.run(compare(vector))
