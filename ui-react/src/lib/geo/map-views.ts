/** Where a map opens: its centre (latitude, longitude) and zoom. */
export interface MapView {
  center: [number, number];
  zoom: number;
}

/** The view a dataset search map opens on. */
export const SEARCH_VIEW: MapView = { center: [25, -95], zoom: 3 };

/** The whole world: the upload form's opening view, since data can come from anywhere. */
export const WORLD_VIEW: MapView = { center: [20, 0], zoom: 2 };
