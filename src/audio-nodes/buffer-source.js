import React from 'react';
import RScheduledSource from './../base/scheduled-source.js';

export default class RBufferSource extends RScheduledSource {
  constructor(props) {
    super(props);

    this.params = {
      buffer: props.buffer || null,
      detune: props.detune || 0,
      loop: props.loop || false,
      loopStart: props.loopStart || 0,
      loopEnd: props.loopEnd || 0,
      playbackRate: props.playbackRate || 1
    };

    this.onEnded = this.onEnded.bind(this);
    this.instantiateNode = this.instantiateNode.bind(this);
  }

  instantiateNode() {
    // Always create a fresh AudioBufferSourceNode: a buffer source that has
    // played to the end (or whose buffer prop changed) cannot be restarted
    // or retargeted reliably. RScheduledSource.rebuildNode() tears down the
    // previous node and guarantees the registry points at this new node.
    this.node = this.context.audio.createBufferSource();
    this.node.addEventListener('ended', this.onEnded);

    this.context.nodes.set(this.props.identifier, this.node);

    this.updateParams = this.updateParams.bind(this);
    this.updateParams(this.props);
  }

  // Playback has ended: the base class rebuilds the node, updates the
  // registry and reconnects in the correct order before notifying consumers.
  onEnded(e) {
    super.onEnded(e);
    if (this.props.onEnded) this.props.onEnded(e);
  }

  componentWillMount() {
    super.componentWillMount();
    this.rebuildNode();
  }

  componentDidMount() {
    this.readyToPlay = !!this.props.buffer;
    super.componentDidMount();
  }

  shouldStartWithPropsChange(prevProps, currentProps) {
    return prevProps.buffer !== currentProps.buffer;
  }

  shouldRebuildNodeOnPropsChange(prevProps, currentProps) {
    // A new AudioBuffer requires a brand new source node; the base class
    // rebuilds + reconnects before schedule() picks up the new buffer.
    return prevProps.buffer !== currentProps.buffer;
  }

  componentDidUpdate(prevProps, prevState) {
    this.readyToPlay = !!this.props.buffer;
    super.componentDidUpdate(prevProps, prevState);
  }
}
