// pose/cage-planes.js — a campy cage in Define Planes, both ways: open one as
// nodes, planes, per-view 2D and a "cage" mesh object (`addCageToModel`), and
// write Define Planes back as a version 2 cage file (`cageFileFromModel`).
// The mapping is pose/cage-file.js's (`cageToPlaneData`,
// `cageFileFromPlaneData`); this module puts it into, and reads it out of, a
// live `PlaneModel`. DOM-free, so Node tests load it.
//
// Opening ADDS to the model: a project's own nodes and planes stay. The
// cage's ids are kept where nothing in the model has had them (a fresh model
// keeps them all, so save -> open gives the same nodes and planes); others get
// new ones, as `PlaneNodePool` never reuses an id. Its 2D goes into the
// session's placements map the model has attached, by node id.

import { PlaneNode, defaultNodeColor } from './plane-nodes.js?v=6573f67c3bc0';
import { PlaneSkeleton } from './plane-data.js?v=6573f67c3bc0';
import { serializePlaneNodes, serializePlanes, serializePlanePlacements } from './plane-serialization.js?v=6573f67c3bc0';
import { cageToPlaneData, cageFileFromPlaneData } from './cage-file.js?v=6573f67c3bc0';

// Ids the model has never handed out: `start` is its next fresh id. Keeps a
// cage id at or past it, else gives the next free one. -> Map(cage id -> id)
function remapIds(ids, start) {
    var map = new Map();
    var kept = ids.filter(function (id) { return id >= start; });
    var next = Math.max(start, kept.length ? Math.max.apply(null, kept) + 1 : start);
    ids.forEach(function (id) { map.set(id, id >= start ? id : next++); });
    return map;
}

/**
 * Open `cage` (pose/cage-file.js `readCage`) in `model` for a session with
 * `cameras`: a node per point, a plane per plane with its outline as its
 * connections, the clicks (and the other
 * points reprojected, `derived`) on the views named as the cameras, and a mesh
 * object "cage" grouping the planes. The model's placements map is the
 * session's (`planeModel()` attaches it).
 *
 * -> {nodes, planes, views, object, renumbered, dropped}: how many nodes and
 * planes were added, the views given 2D, the new mesh object, whether any id
 * had to change, and cameras clicked in the file that the session lacks.
 */
export function addCageToModel(model, cage, cameras) {
    var data = cageToPlaneData(cage, cameras);
    var pool = model.pool;
    var nodeIds = remapIds(data.planeNodes.map(function (n) { return n.id; }), pool._nextId || 1);
    var planeIds = remapIds(data.planes.map(function (q) { return q.id; }), model._nextPlaneId || 1);
    var renumbered = false;
    nodeIds.forEach(function (v, k) { if (v !== k) renumbered = true; });
    planeIds.forEach(function (v, k) { if (v !== k) renumbered = true; });

    data.planeNodes.forEach(function (d) {
        var id = nodeIds.get(d.id);
        var node = new PlaneNode(id, d.name, d.color || defaultNodeColor(pool._colorSeq || 0), d.pin || 'none');
        // `force`: a pinned node refuses ordinary writes, and this is its coordinate.
        if (d.xyz) node.setPoint3d(d.xyz, { force: true });
        pool.adoptNode(node);
        model.placements.forEach(function (inst) { inst.appendNode(id); });
    });

    data.planes.forEach(function (d) {
        var edges = (d.edges || []).map(function (e) { return [nodeIds.get(e[0]), nodeIds.get(e[1])]; });
        var plane = new PlaneSkeleton(planeIds.get(d.id), d.name, d.nodeIds.map(function (i) { return nodeIds.get(i); }), edges);
        if (d.color) plane.color = d.color;
        model.adoptPlane(plane);
    });

    var obj = model.meshObjects.createObject(data.meshObject.name);
    data.meshObject.planeIds.forEach(function (pid) { obj.addPlane(planeIds.get(pid)); });

    var views = [];
    data.planePlacements.forEach(function (rec) {
        var inst = model.ensureInstance(rec.view);
        (rec.points || []).forEach(function (e) {
            var idx = pool.indexOf(nodeIds.get(e.n));
            if (idx < 0) return;
            inst.setPoint(idx, e.xy[0], e.xy[1]);
            if (e.derived) inst.setNodeDerived(idx, true);
        });
        (rec.planes || []).forEach(function (pid) { inst.placedPlanes.add(planeIds.get(pid)); });
        inst.modified = true;
        views.push(rec.view);
    });

    return {
        nodes: data.planeNodes.length, planes: data.planes.length, views: views,
        object: obj, renumbered: renumbered, dropped: data.dropped,
    };
}

/**
 * The cage as plane metadata (`metadata.lucid`'s `planeNodes` and `planes`
 * shapes, with the file's ids), for `planeMetadataConflict`: is this cage
 * already open in the model, under the same ids and names?
 */
export function cagePlaneMetadata(cage, cameras) {
    var data = cageToPlaneData(cage, cameras);
    return { planeNodes: data.planeNodes, planes: data.planes };
}

/**
 * A version 2 cage file (an object; `cageFileFromPlaneData`) from the model's
 * nodes and planes and one session's `placements` (its 2D: the clicks), with
 * the session's `cameras`. Throws when there is no floor to make the box from.
 */
export function cageFileFromModel(model, placements, cameras, opts) {
    return cageFileFromPlaneData({
        planeNodes: serializePlaneNodes(model.pool) || [],
        planes: serializePlanes(model.planes) || [],
        planePlacements: serializePlanePlacements(placements, model.pool) || [],
    }, cameras, opts);
}

/** The cage file's text, as campy writes it (indent 1, a newline at the end). */
export function cageFileText(file) {
    return JSON.stringify(file, null, 1) + '\n';
}
