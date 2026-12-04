import React from 'react';
import RAudioNode from './audio-node.js';

/**
 * Any RAudioNode that can be scheduled to start/end is a RScheduledSource
 *
 * @class      RScheduledSource (name)
 */
export default class RScheduledSource extends RAudioNode {
  constructor(props) {
    super(props);
    this.readyToPlay = false;
    this.playbackScheduled = false;
    // flipped on unmount so a late 'ended' event from a replaced node
    // cannot rebuild the component or re-register its identifier
    this.unmounted = false;

    this.onEnded = this.onEnded.bind(this);
    this.schedule = this.schedule.bind(this);
    this.rebuildNode = this.rebuildNode.bind(this);
  }

  /**
   * Replaces the underlying Web Audio source node with a fresh one.
   *
   * Every rebuild goes through this method so that the node registry
   * (`this.context.nodes`, keyed by identifier) is always refreshed to the
   * new node BEFORE any reconnection is performed. The previous node's
   * `ended` listener is removed and its connections are torn down, so an
   * old source can never trigger another rebuild or leave stale connections
   * behind.
   *
   * Subclasses implement {@link instantiateNode} to create and configure the
   * concrete AudioNode (and may themselves register it); this method makes
   * the registry update authoritative for every rebuild path.
   *
   * @return {AudioNode} the newly created node
   */
  rebuildNode() {
    const previousNode = this.node;

    if (previousNode) {
      try {
        previousNode.removeEventListener('ended', this.onEnded);
      } catch (e) {
        // minimal AudioNode doubles may not implement removeEventListener
      }
      try {
        previousNode.disconnect();
      } catch (e) {
        // the node may already have been detached by Web Audio
      }
    }

    this.instantiateNode();

    if (this.node && this.props.identifier) {
      this.context.nodes.set(this.props.identifier, this.node);
    }

    return this.node;
  }

  onEnded() {
    // Ignore events coming from nodes of a component that has unmounted
    // (or from a node that was replaced while playback was running).
    if (this.unmounted) return;

    this.playbackScheduled = false;
    // Web Audio removes a finished source from the graph, so reinstantiate it.
    // rebuildNode() refreshes the registry first; connectToAllDestinations()
    // runs afterwards so downstream pipes resolving the identifier through
    // the registry reach the brand new node.
    this.rebuildNode();
    this.connectToAllDestinations(this.props.destination, this.node);
  }

  schedule() {
    const shouldScheduleStart =
      typeof this.props.start === 'number' &&
      this.readyToPlay &&
      !this.playbackScheduled &&
      (typeof this.props.stop !== 'number' || this.props.start < this.props.stop);

    const shouldScheduleStop =
      typeof this.props.stop === 'number';

    if (shouldScheduleStart) {
      this.node.start(this.props.start || 0, this.props.offset || 0, this.props.duration);
      this.playbackScheduled = true;
    }

    if (shouldScheduleStop) {
      this.node.stop(this.props.stop);
    }
  }
  /**
  Overriding this method enables sources to specify special conditions when playback should be rescheduled.
  e.g. BufferSource should be rescheduled if a new buffer is provided
  **/
  shouldStartWithPropsChange() {
    return false;
  }

  /**
   * Overriding this method enables sources to specify prop changes which
   * require the underlying AudioNode to be rebuilt before rescheduling.
   * e.g. RBufferSource must create a new AudioBufferSourceNode when its
   * `buffer` prop changes, because an already-started source cannot be
   * reassigned to a different buffer and restarted reliably.
   **/
  shouldRebuildNodeOnPropsChange(prevProps, nextProps) {
    return false;
  }

  componentDidMount() {
    super.componentDidMount();
    this.schedule();
  }

  componentDidUpdate(prevProps, prevState) {
    super.componentDidUpdate(prevProps, prevState);

    const startChanged = prevProps.start !== this.props.start;
    const stopChanged = prevProps.stop !== this.props.stop;
    const rescheduleOnPropsChange = this.shouldStartWithPropsChange(prevProps, this.props);

    if (this.shouldRebuildNodeOnPropsChange(prevProps, this.props)) {
      // The current node cannot represent the new props (e.g. a new buffer).
      // Discard its scheduling state, rebuild, refresh the registry and
      // reconnect - all before schedule() runs below.
      this.playbackScheduled = false;
      this.rebuildNode();
      this.connectToAllDestinations(this.props.destination, this.node);
    }

    if (startChanged || stopChanged || rescheduleOnPropsChange) {
      this.schedule();
    }
  }

  componentWillUnmount() {
    this.unmounted = true;

    if (this.node) {
      try {
        this.node.removeEventListener('ended', this.onEnded);
      } catch (e) {
        // minimal AudioNode doubles may not implement removeEventListener
      }
      try {
        this.node.disconnect();
      } catch (e) {
        // already disconnected
      }
    }

    // RAudioNode.componentWillUnmount disconnects the node and removes the
    // identifier from the node registry so destroyed components are no
    // longer resolvable by the pipeline graph.
    super.componentWillUnmount();
  }
}
