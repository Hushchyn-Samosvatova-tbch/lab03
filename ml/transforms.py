import numpy as np
from sklearn.base import BaseEstimator, TransformerMixin


class QuantileClipper(TransformerMixin, BaseEstimator):

    def __init__(self, low=0.01, high=0.99):
        self.low, self.high = low, high

    def fit(self, X, y=None):
        self.bounds_ = np.quantile(np.asarray(X, float), [self.low, self.high], axis=0)
        return self

    def transform(self, X):
        return np.clip(np.asarray(X, float), self.bounds_[0], self.bounds_[1])

    def get_feature_names_out(self, names=None):
        return np.asarray(names)
