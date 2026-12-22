from django.urls import path
from core.api import api

urlpatterns = [
    path("v2/", api.urls),
]
