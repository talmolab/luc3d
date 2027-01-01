/**
 * move-poses.js — the poses of a video that moves to another session.
 *
 * What a pose points to by number means something only in its own session: its track is a
 * place in `session.tracks`, its identity an id in `session.identities`, and its points are
 * in the order of `session.skeleton`'s nodes. Handed over as they were, a pose on the
 * second track was on whatever the other session lists second, another animal, or on none
 * at all in a session made with "+" (it lists only `track_0`), and the next save wrote that.
 *
 * So a track and an identity are followed to their NAME in the session the pose leaves, and
 * looked up by that name in the one it joins, which gets the names it lacks. Points are not
 * moved at all into a session whose skeleton has other nodes (`moveRefusal`).
 *
 * DOM-free.
 */

import { FrameGroup, UnlinkedInstance } from './pose-data.js?v=18fef7943b79';

/**
 * Why these cameras' poses cannot go to `toSession`, or null when they can. Its skeleton
 * has other nodes, or the same in another order: the points would be read under the wrong
 * node names. A camera with no pose can always move.
 * @param {Session} fromSession
 * @param {Session} toSession
 * @param {string[]} cameraNames
 * @returns {string|null}
 */
export function moveRefusal(fromSession, toSession, cameraNames) {
    var here = fromSession.skeleton ? fromSession.skeleton.nodes : [];
    var there = toSession.skeleton ? toSession.skeleton.nodes : [];
    if (here.length === there.length && here.every(function (n, i) { return n === there[i]; })) return null;
    var posed = cameraNames.filter(function (name) {
        for (var fg of fromSession.frameGroups.values()) {
            if (fg.getInstances(name).length || fg.getUnlinkedInstances(name).length) return true;
        }
        return false;
    });
    if (posed.length === 0) return null;
    return toSession.name + ' has another skeleton, so the poses of ' + posed.join(', ')
        + ' would be read under the wrong node names';
}

/**
 * Index in one list of names -> index of the same name in another. Two animals' tracks can
 * share a name (files merged in SLEAP), so the second of a name is the second of it there
 * too. A name the other list lacks is added to it, once a moved pose needs it.
 * @param {string[]} names
 * @param {function(): string[]} namesThere - the other list as it is now
 * @param {function(string): void} add - append a name to the other list
 * @returns {function(number): number}
 */
function sameName(names, namesThere, add) {
    var known = new Map();
    return function (i) {
        if (known.has(i)) return known.get(i);
        var nth = names.slice(0, i).filter(function (n) { return n === names[i]; }).length;
        var places = [];
        namesThere().forEach(function (n, k) { if (n === names[i]) places.push(k); });
        while (places.length <= nth) {
            add(names[i]);
            places.push(namesThere().length - 1);
        }
        known.set(i, places[nth]);
        return places[nth];
    };
}

/**
 * Move every loaded pose of these cameras, user-made and predicted, into `toSession`, as
 * unlinked instances on the tracks and identities of the same names. What only a group knew
 * (an identity given to the group, its 3D) stays behind with it.
 *
 * `toSession` must already list the cameras, and `fromSession` still list them: an identity
 * is keyed by the camera's place in that list (`Session._fimKey`).
 * @param {Session} fromSession
 * @param {Session} toSession
 * @param {string[]} cameraNames
 */
export function movePoses(fromSession, toSession, cameraNames) {
    var trackThere = sameName(fromSession.tracks, function () { return toSession.tracks; },
        function (name) { toSession.tracks.push(name); });
    var nameOf = function (identity) { return identity.name; };
    var identityThere = sameName(fromSession.identities.map(nameOf),
        function () { return toSession.identities.map(nameOf); },
        function (name) { toSession.addIdentity(name); });
    var identitiesMoved = false;

    /** The id in `toSession` of identity `id`; negative ("has none") and null stay. */
    function identityIdThere(id) {
        if (id == null || id < 0) return id;
        var place = fromSession.identities.findIndex(function (x) { return x.id === id; });
        if (place < 0) return null;
        identitiesMoved = true;
        return toSession.identities[identityThere(place)].id;
    }

    function movePose(inst, frameIdx, cameraName, tracksThere) {
        var track = inst.trackIdx;
        var id = identityIdThere(track == null ? inst.identityId
            : fromSession.getFrameIdentityValue(frameIdx, cameraName, track));
        // A number past the end of the list names no track, here or there.
        if (track != null && track >= 0) inst.trackIdx = track < fromSession.tracks.length ? trackThere(track) : null;
        inst.identityId = inst.trackIdx == null && id != null && id >= 0 ? id : null;
        // A pose that was in this view there already keeps its identity.
        if (inst.trackIdx == null || tracksThere.has(inst.trackIdx)) return;
        // Also when it has none: an entry left from before the video was moved away is old.
        // (A calibrated session keeps its camera, and that camera's entries with it.)
        if (id == null) toSession.deleteFrameIdentity(frameIdx, cameraName, inst.trackIdx);
        else toSession.setFrameIdentity(frameIdx, cameraName, inst.trackIdx, id);
    }

    cameraNames.forEach(function (cameraName) {
        for (var [frameIdx, fg] of fromSession.frameGroups) {
            var moving = fg.getInstances(cameraName).map(function (inst) { return new UnlinkedInstance(inst, cameraName); })
                .concat(fg.getUnlinkedInstances(cameraName));
            if (moving.length > 0) {
                if (!toSession.frameGroups.has(frameIdx)) toSession.addFrameGroup(new FrameGroup(frameIdx));
                var destFg = toSession.getFrameGroup(frameIdx);
                var tracksThere = new Set();
                destFg.getInstances(cameraName).forEach(function (inst) { tracksThere.add(inst.trackIdx); });
                destFg.getUnlinkedInstances(cameraName).forEach(function (ul) { tracksThere.add(ul.instance.trackIdx); });
                for (var i = 0; i < moving.length; i++) {
                    movePose(moving[i].instance, frameIdx, cameraName, tracksThere);
                    destFg.addUnlinkedInstance(cameraName, moving[i]);
                }
            }
            fg.instances.delete(cameraName);
            fg.unlinkedInstances.delete(cameraName);
        }
    });
    // Track All asks before it replaces these (pose/hand-identities.js).
    if (identitiesMoved) toSession.noteHandIdentityChange();
}
